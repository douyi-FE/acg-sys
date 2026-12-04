import * as fs from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { WorkerFault } from './contracts'
import {
  PROTOCOL_SCHEMA_VERSION, REQUEST_MAX_JSON_BYTES, RECEIPT_MAX_JSON_BYTES,
  canonicalJson, validateImageReceipt, validateImageRequest,
} from './protocol'
import type { ImageWorkerReceipt, ImageWorkerRequest } from './protocol'

/**
 * Image Worker file-mailbox (stage 6.3.2-B1).
 *
 * Local, private, no-replace file handoff between the Orchestrator and the
 * Worker. Only the caller-provided trusted root is used; every path inside is
 * derived from validated UUIDs or fixed file names, never from message
 * content, and every resolved path is verified to stay inside the root.
 *
 * Atomic publication: the payload is first written to an exclusive hidden
 * temp file (O_CREAT|O_EXCL, 0600) with short writes looped, fsynced, and
 * read back byte-for-byte. The final name is then created with link(), which
 * POSIX defines as failing with EEXIST instead of replacing an existing
 * target — a portable no-replace publish on macOS APFS (no renameat2 /
 * RENAME_NOREPLACE is assumed). The parent directory is fsynced after the
 * link, the temp name is unlinked, and the parent is fsynced again.
 * Consumers therefore only ever observe the final name and never a
 * half-written payload. Crashes before the link leave an unreferenced temp
 * file and no final file (safe to retry). A crash exactly between link and
 * temp cleanup leaves a complete final file carrying a second (temp) link:
 * readers detect nlink > 1, retry briefly (the normal publisher removes the
 * temp within microseconds), and then fail closed — nothing is ever silently
 * deleted or re-derived.
 *
 * Identity layers that must NOT be merged (see 6.3.2-A): mailbox admissions
 * decide which party may claim an operation; EvidenceStore operation claims
 * (storage.ts, UNKNOWN_OUTCOME semantics) prevent duplicate model submits;
 * Request/Receipt files are inter-process facts; FileStore business dispatch
 * comes later. This module touches none of the others.
 */
export const MAX_ADMISSION_JSON_BYTES = 64 * 1024
export const MAX_CONTROL_JSON_BYTES = 64 * 1024
/** Grace period for another publisher's in-flight publish (link→cleanup). */
const PUBLISH_GRACE_MS = 500
const PUBLISH_POLL_MS = 20
const TEMP = '.mailbox-temp-'
const DECISION_FILE = 'decision.json'

export type DecisionKind = 'CLAIMED' | 'CANCELLED_BEFORE_CLAIM'
export interface AdmissionDecision {
  schemaVersion: typeof PROTOCOL_SCHEMA_VERSION
  operationId: string
  requestDigest: string
  decision: DecisionKind
  decidedAt: string
  workerRunId?: string
  reason?: string
  admissionDigest: string
}
export interface ControlIntent {
  schemaVersion: typeof PROTOCOL_SCHEMA_VERSION
  operationId: string
  controlId: string
  intent: 'CANCEL_EXECUTION'
  createdAt: string
  reason: string
  controlDigest: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const HEX64 = /^[0-9a-f]{64}$/
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/

const fault = (code: string, message: string, cause?: unknown): WorkerFault =>
  new WorkerFault(code, message, ...(cause === undefined ? [] : [{ cause }]))
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const uid = () => process.getuid?.() ?? -1
const digestless = (value: Record<string, unknown>, field: string): Buffer => {
  const copy = { ...value }
  delete copy[field]
  return canonicalJson(copy)
}
const hex64 = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || !HEX64.test(value)) {
    throw fault('MAILBOX_CORRUPT', `${what} is not a SHA-256 digest`)
  }
  return value
}
const sleep = (ms: number) => {
  // Synchronous pause; safe on the main thread, fails fast elsewhere.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export class Mailbox {
  private ready = false

  constructor(private readonly root: string) {}

  /** privateMode: the mailbox root and everything under it must be 0700-class;
   *  ancestor chain above the root only must not be group/other writable. */
  private directory(path: string, privateMode = true): void {
    const stat = fs.lstatSync(path)
    if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (stat.uid !== uid() && (privateMode || stat.uid !== 0)) ||
      (stat.mode & (privateMode ? 0o077 : 0o022))) {
      throw fault('MAILBOX_PATH_UNSAFE', 'Mailbox directory is not private or is a symlink')
    }
  }

  private syncDirectory(path: string): void {
    const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  }

  initialize(): void {
    if (this.ready) return
    if (process.platform === 'win32' || !isAbsolute(this.root) ||
      resolve(this.root) !== this.root || this.root === parse(this.root).root) {
      throw fault('MAILBOX_PATH_UNSAFE', 'Mailbox root must be a private absolute directory, not the volume root')
    }
    // Build the chain from the filesystem root down, never following symlinks.
    const chain: string[] = []
    for (let p = this.root; ; p = dirname(p)) {
      chain.unshift(p)
      if (p === dirname(p)) break
    }
    for (const path of chain) {
      try {
        this.directory(path, path === this.root)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw fault('MAILBOX_PATH_UNSAFE', 'Mailbox root chain is unsafe', error)
        }
        fs.mkdirSync(path, { mode: 0o700 })
        this.directory(path)
        this.syncDirectory(dirname(path))
      }
    }
    for (const name of ['requests', 'admissions', 'controls', 'receipts']) {
      const path = join(this.root, name)
      try { fs.mkdirSync(path, { mode: 0o700 }) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw fault('MAILBOX_PATH_UNSAFE', 'Mailbox section could not be created', error)
        }
      }
      this.directory(path)
      this.syncDirectory(path)
    }
    this.syncDirectory(this.root)
    this.ready = true
  }

  private check(): void {
    if (!this.ready) throw fault('MAILBOX_NOT_INITIALIZED', 'Mailbox is not initialized')
    // Revalidate the whole namespace before every operation.
    for (let p = this.root; ; p = dirname(p)) {
      this.directory(p, p === this.root)
      if (p === dirname(p)) break
    }
    for (const name of ['requests', 'admissions', 'controls', 'receipts']) this.directory(join(this.root, name))
  }

  /** Inside-root containment for a path whose segments are validated above. */
  private contained(path: string): string {
    const resolved = resolve(path)
    if (!resolved.startsWith(`${resolve(this.root)}/`)) {
      throw fault('MAILBOX_PATH_UNSAFE', 'Resolved path escaped the mailbox root')
    }
    return resolved
  }

  private orderedId(id: unknown, what: string): string {
    if (typeof id !== 'string' || !UUID.test(id)) {
      throw fault('MAILBOX_PATH_UNSAFE', `${what} is not a valid UUID; refusing to build a path`)
    }
    return id
  }

  private isAbsent(path: string): boolean {
    try {
      fs.lstatSync(path)
      return false
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
      throw fault('MAILBOX_PATH_UNSAFE', 'Mailbox path is not lstatable', error)
    }
  }

  /**
   * FD-identity-checked private read; never interprets damage as absence.
   * A non-ENOENT lstat failure and any identity/mode mismatch throw
   * MAILBOX_PATH_UNSAFE; size/mid-read changes throw MAILBOX_CORRUPT.
   */
  private readFinal(path: string, limit: number): Buffer {
    const before = fs.lstatSync(path)
    // nlink must be exactly 1: the publisher briefly holds a second (temp)
    // link; a lingering one means a publisher crashed mid-cleanup.
    if (!before.isFile() || before.isSymbolicLink() || before.uid !== uid() ||
      (before.mode & 0o077) || before.size > limit) {
      throw fault('MAILBOX_PATH_UNSAFE', 'Final file is not a private regular file of bounded size')
    }
    if (before.nlink !== 1) {
      throw fault('MAILBOX_LINK_TRANSIENT', 'Final file carries an extra hard link; publisher may be mid-cleanup')
    }
    const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const stat = fs.fstatSync(fd)
      if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino ||
        stat.uid !== uid() || (stat.mode & 0o077) || stat.size > limit) {
        throw fault('MAILBOX_PATH_UNSAFE', 'Final file changed identity or permissions during open')
      }
      if (stat.nlink !== 1) {
        throw fault('MAILBOX_LINK_TRANSIENT', 'Final file carries an extra hard link; publisher may be mid-cleanup')
      }
      const bytes = Buffer.alloc(stat.size)
      let offset = 0
      while (offset < bytes.length) {
        const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset as number)
        if (!n) throw fault('MAILBOX_CORRUPT', 'Final file is shorter than its declared size')
        offset += n
      }
      if (fs.readSync(fd, Buffer.alloc(1), 0, 1, offset) !== 0) {
        throw fault('MAILBOX_CORRUPT', 'Final file is longer than its declared size')
      }
      const after = fs.fstatSync(fd)
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
        throw fault('MAILBOX_CORRUPT', 'Final file changed while being read')
      }
      return bytes
    } finally { fs.closeSync(fd) }
  }

  /** Read a canonical JSON final file, retrying through another publisher's transient cleanup window. */
  private finalJson(path: string, limit: number, what: string): { bytes: Buffer; value: Record<string, unknown> } {
    for (let attempt = 0; ; attempt++) {
      let bytes: Buffer, value: unknown
      try {
        bytes = this.readFinal(path, limit)
        value = JSON.parse(bytes.toString('utf8'))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error
        if (error instanceof WorkerFault && error.code === 'MAILBOX_LINK_TRANSIENT' &&
          attempt < PUBLISH_GRACE_MS / PUBLISH_POLL_MS) {
          // Either a live publisher has not yet removed its temp link, or a
          // crashed one never will; after the grace period this fails closed.
          sleep(PUBLISH_POLL_MS)
          continue
        }
        if (error instanceof WorkerFault) throw error
        throw fault('MAILBOX_CORRUPT', `${what} is truncated, non-canonical or malformed; not interpreting as absent`, error)
      }
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.getPrototypeOf(value) !== Object.prototype) {
        throw fault('MAILBOX_CORRUPT', `${what} is not a JSON object`)
      }
      // Stored files must be canonical key-sorted JSON, so the digest of the
      // parsed value equals the digest of the stored bytes.
      if (!canonicalJson(value).equals(bytes)) {
        throw fault('MAILBOX_CORRUPT', `${what} is not stored in canonical form`)
      }
      return { bytes, value: value as Record<string, unknown> }
    }
  }

  /**
   * No-replace publish: exclusive temp, full write, fsync, verified readback,
   * then link() (fails with EEXIST if the final name already exists), then
   * parent fsync, temp cleanup, second parent fsync. Returns EXISTS when the
   * final name was already present; the caller decides idempotency/conflict.
   */
  private publish(dir: string, finalName: string, bytes: Buffer): 'PUBLISHED' | 'EXISTS' {
    const final = this.contained(join(dir, finalName))
    const temp = join(dir, `${TEMP}${randomUUID()}`)
    let linked = false
    try {
      const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT |
        fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)
      try {
        let offset = 0
        while (offset < bytes.length) {
          const n = fs.writeSync(fd, bytes, offset, bytes.length - offset, offset as number)
          if (n <= 0) throw fault('MAILBOX_CORRUPT', 'Publish write made no progress')
          offset += n
        }
        fs.fsyncSync(fd)
      } finally { fs.closeSync(fd) }
      if (!this.readFinal(temp, bytes.length).equals(bytes)) {
        throw fault('MAILBOX_CORRUPT', 'Published temp file failed readback verification')
      }
      try {
        fs.linkSync(temp, final)
        linked = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'EXISTS'
        throw fault('MAILBOX_CORRUPT', 'No-replace publish link failed', error)
      }
      this.syncDirectory(dir)
      return 'PUBLISHED'
    } finally {
      let removed = false
      try { fs.unlinkSync(temp); removed = true } catch { /* ENOENT is fine */ }
      if (removed && linked) {
        try { this.syncDirectory(dir) } catch { /* publish outcome already decided */ }
      }
    }
  }

  /** Publishes bytes, or verifies an already-present final file. Never overwrites. */
  private publicationBytes(dir: string, finalName: string, bytes: Buffer, limit: number,
    revalidate: (value: Record<string, unknown>) => void): void {
    if (this.publish(dir, finalName, bytes) === 'PUBLISHED') return
    // The final name already exists: validate it, then compare content.
    const { value } = this.finalJson(join(dir, finalName), limit, 'existing final file')
    try {
      revalidate(value)
    } catch (error) {
      throw fault('MAILBOX_CONFLICT', 'Existing final file failed protocol validation; not overwritten', error)
    }
    if (!canonicalJson(value).equals(bytes)) {
      throw fault('MAILBOX_CONFLICT', 'Final file already exists with different content; not overwritten')
    }
  }

  private requestPath(operationId: string): string {
    return this.contained(join(this.root, 'requests', `${this.orderedId(operationId, 'operationId')}.json`))
  }

  publishRequest(request: ImageWorkerRequest): void {
    // Re-run full protocol validation; never trust the caller's typing.
    const validated = validateImageRequest(request)
    const bytes = canonicalJson(validated)
    if (bytes.length > REQUEST_MAX_JSON_BYTES) throw fault('MAILBOX_CONFLICT', 'Request exceeds the JSON size limit')
    this.check()
    this.publicationBytes(join(this.root, 'requests'), `${validated.operationId}.json`, bytes,
      REQUEST_MAX_JSON_BYTES, value => { validateImageRequest(value) })
  }

  /** Absent → null; present-but-damaged → throws, never "absent". */
  readRequest(operationId: string): ImageWorkerRequest | null {
    this.check()
    const final = this.requestPath(operationId)
    if (this.isAbsent(final)) return null
    try {
      const { value } = this.finalJson(final, REQUEST_MAX_JSON_BYTES, 'request')
      return validateImageRequest(value)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error instanceof WorkerFault && error.code === 'PROTOCOL_INVALID'
        ? fault('MAILBOX_CORRUPT', 'Stored request failed protocol validation', error)
        : error instanceof WorkerFault ? error : fault('MAILBOX_CORRUPT', 'Request cannot be read', error)
    }
  }

  private admissionDir(operationId: string): string {
    return this.contained(join(this.root, 'admissions', this.orderedId(operationId, 'operationId')))
  }

  private readDecision(dir: string, expectedOperationId: string): AdmissionDecision {
    const { value } = this.finalJson(join(dir, DECISION_FILE), MAX_ADMISSION_JSON_BYTES, 'admission decision')
    const required = Object.hasOwn(value, 'workerRunId')
      ? ['schemaVersion', 'operationId', 'requestDigest', 'decision', 'decidedAt', 'workerRunId', 'admissionDigest']
      : ['schemaVersion', 'operationId', 'requestDigest', 'decision', 'decidedAt', 'reason', 'admissionDigest']
    for (const key of Object.keys(value)) if (!required.includes(key)) {
      throw fault('MAILBOX_CORRUPT', `Admission decision has unknown field ${key}`)
    }
    for (const key of required) if (!Object.hasOwn(value, key)) {
      throw fault('MAILBOX_CORRUPT', `Admission decision is missing field ${key}`)
    }
    if (value.schemaVersion !== PROTOCOL_SCHEMA_VERSION) {
      throw fault('MAILBOX_CORRUPT', 'Admission decision has an unknown schemaVersion')
    }
    const operationId = this.orderedId(value.operationId, 'decision operationId')
    // A decision is bound to the directory (operation) it lives under.
    if (operationId !== expectedOperationId) {
      throw fault('MAILBOX_CORRUPT', 'Admission decision operationId does not match its directory')
    }
    const decision: AdmissionDecision = {
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      operationId,
      requestDigest: hex64(value.requestDigest, 'decision requestDigest'),
      decision: value.decision === 'CLAIMED' || value.decision === 'CANCELLED_BEFORE_CLAIM'
        ? value.decision
        : (() => { throw fault('MAILBOX_CORRUPT', 'Admission decision has an unknown outcome') })(),
      decidedAt: typeof value.decidedAt === 'string' && Number.isFinite(Date.parse(value.decidedAt))
        ? value.decidedAt
        : (() => { throw fault('MAILBOX_CORRUPT', 'Admission decision has an invalid decidedAt') })(),
      admissionDigest: hex64(value.admissionDigest, 'decision admissionDigest'),
    }
    if (decision.decision === 'CLAIMED') {
      if (typeof value.workerRunId !== 'string' || !RUN_ID.test(value.workerRunId)) {
        throw fault('MAILBOX_CORRUPT', 'CLAIMED decision has an invalid workerRunId')
      }
      decision.workerRunId = value.workerRunId
    } else {
      if (typeof value.reason !== 'string' || !CODE.test(value.reason)) {
        throw fault('MAILBOX_CORRUPT', 'CANCELLED_BEFORE_CLAIM decision has an invalid reason code')
      }
      decision.reason = value.reason
    }
    if (sha(digestless(value, 'admissionDigest')) !== decision.admissionDigest) {
      throw fault('MAILBOX_CORRUPT', 'Admission decision digest mismatch')
    }
    return decision
  }

  /** Waits out another party's in-flight publish, then returns the decision or null (half). */
  private awaitDecision(dir: string, expectedOperationId: string): AdmissionDecision | null {
    for (let waited = 0; waited <= PUBLISH_GRACE_MS; waited += PUBLISH_POLL_MS) {
      try {
        return this.readDecision(dir, expectedOperationId)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          if (waited >= PUBLISH_GRACE_MS) return null // half decision: never reset
          sleep(PUBLISH_POLL_MS)
          continue
        }
        throw error
      }
    }
    return null
  }

  /**
   * Publishes exactly one immutable admission decision for the operation.
   * No timeout, heartbeat loss, crash or retry can remove or replace a
   * decision once its directory carries one; a directory without a readable
   * decision after the grace period blocks new claims instead of being reset.
   * The decision is bound to the operation AND to the request digest: an
   * existing decision for a different digest is a conflict, never a success.
   */
  private decideAdmission(operationId: string,
    draft: { decision: DecisionKind; requestDigest: string; workerRunId?: string; reason?: string }): AdmissionDecision {
    this.check()
    const dir = this.admissionDir(operationId)
    const existingFor = (existing: AdmissionDecision): AdmissionDecision => {
      if (existing.requestDigest !== draft.requestDigest) {
        throw fault('MAILBOX_CONFLICT', 'Admission already decided for a different request digest; not reused')
      }
      return existing
    }
    try {
      fs.mkdirSync(dir, { mode: 0o700 })
      this.syncDirectory(dirname(dir))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw fault('MAILBOX_PATH_UNSAFE', 'Admission directory could not be created', error)
      }
      this.directory(dir)
      // The directory exists: another party is mid-publish or crashed.
      const existing = this.awaitDecision(dir, operationId)
      if (existing) return existingFor(existing) // lost the race; read, never rewrite
      throw fault('MAILBOX_CONFLICT', 'Admission directory exists without a readable decision; blocked')
    }
    const value = {
      schemaVersion: PROTOCOL_SCHEMA_VERSION, operationId,
      requestDigest: draft.requestDigest, decision: draft.decision,
      decidedAt: new Date().toISOString(),
      ...(draft.decision === 'CLAIMED' ? { workerRunId: draft.workerRunId } : { reason: draft.reason }),
    }
    const bytes = canonicalJson({ ...value, admissionDigest: sha(digestless(value, 'admissionDigest')) })
    if (bytes.length > MAX_ADMISSION_JSON_BYTES) throw fault('MAILBOX_CONFLICT', 'Admission decision exceeds the JSON size limit')
    if (this.publish(dir, DECISION_FILE, bytes) === 'EXISTS') {
      const existing = this.awaitDecision(dir, operationId)
      if (!existing) throw fault('MAILBOX_CORRUPT', 'Existing admission decision is unreadable')
      return existingFor(existing)
    }
    return this.readDecision(dir, operationId)
  }

  claimAdmission(operationId: string, requestDigest: string, workerRunId: string): AdmissionDecision {
    if (typeof workerRunId !== 'string' || !RUN_ID.test(workerRunId) || !HEX64.test(requestDigest)) {
      throw fault('MAILBOX_CORRUPT', 'Invalid claim input')
    }
    return this.decideAdmission(operationId, { decision: 'CLAIMED', requestDigest, workerRunId })
  }

  /** Competes for the CANCELLED_BEFORE_CLAIM decision; loses gracefully to an existing CLAIMED. */
  cancelAdmission(operationId: string, requestDigest: string, reason: string): AdmissionDecision {
    if (typeof reason !== 'string' || !CODE.test(reason) || !HEX64.test(requestDigest)) {
      throw fault('MAILBOX_CORRUPT', 'Invalid cancel input')
    }
    return this.decideAdmission(operationId, { decision: 'CANCELLED_BEFORE_CLAIM', requestDigest, reason })
  }

  /** Absent → null; directory without readable decision → throws (half decision blocks). */
  readAdmission(operationId: string): AdmissionDecision | null {
    this.check()
    const dir = this.admissionDir(operationId)
    if (this.isAbsent(dir)) return null
    this.directory(dir)
    const decision = this.awaitDecision(dir, operationId)
    if (!decision) throw fault('MAILBOX_CORRUPT', 'Admission directory has no readable decision; not interpreting as absent')
    return decision
  }

  private controlDir(operationId: string): string {
    return this.contained(join(this.root, 'controls', this.orderedId(operationId, 'operationId')))
  }

  /** Publishes an immutable cancel INTENT. This is not a cancellation success. */
  publishControlIntent(operationId: string, reason: string): { controlId: string; state: 'INTENT_PUBLISHED' } {
    if (typeof reason !== 'string' || !CODE.test(reason)) throw fault('MAILBOX_CORRUPT', 'Invalid control reason')
    this.check()
    const dir = this.controlDir(operationId)
    try { fs.mkdirSync(dir, { mode: 0o700 }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw fault('MAILBOX_PATH_UNSAFE', 'Control directory could not be created', error)
      }
      this.directory(dir)
    }
    const controlId = randomUUID()
    const value = {
      schemaVersion: PROTOCOL_SCHEMA_VERSION, operationId, controlId,
      intent: 'CANCEL_EXECUTION', createdAt: new Date().toISOString(), reason,
    }
    const bytes = canonicalJson({ ...value, controlDigest: sha(digestless(value, 'controlDigest')) })
    if (bytes.length > MAX_CONTROL_JSON_BYTES) throw fault('MAILBOX_CONFLICT', 'Control intent exceeds the JSON size limit')
    this.publicationBytes(dir, `${controlId}.json`, bytes, MAX_CONTROL_JSON_BYTES,
      value => this.validateControl(value, `${controlId}.json`, operationId))
    return { controlId, state: 'INTENT_PUBLISHED' }
  }

  /** Lists published cancel intents. Temp files are never matched or read. */
  readControlIntents(operationId: string): ControlIntent[] {
    this.check()
    const dir = this.controlDir(operationId)
    if (this.isAbsent(dir)) return []
    this.directory(dir)
    const intents: ControlIntent[] = []
    for (const name of fs.readdirSync(dir).sort()) {
      if (name.startsWith(TEMP) || !name.endsWith('.json') || !UUID.test(name.slice(0, -'.json'.length))) continue
      const { value } = this.finalJson(join(dir, name), MAX_CONTROL_JSON_BYTES, 'control intent')
      intents.push(this.validateControl(value, name, operationId))
    }
    return intents
  }

  private validateControl(value: Record<string, unknown>, name: string, expectedOperationId: string): ControlIntent {
    const fields = ['schemaVersion', 'operationId', 'controlId', 'intent', 'createdAt', 'reason', 'controlDigest']
    for (const key of Object.keys(value)) if (!fields.includes(key)) {
      throw fault('MAILBOX_CORRUPT', `Control intent has unknown field ${key}`)
    }
    for (const key of fields) if (!Object.hasOwn(value, key)) {
      throw fault('MAILBOX_CORRUPT', `Control intent is missing field ${key}`)
    }
    if (value.schemaVersion !== PROTOCOL_SCHEMA_VERSION || value.intent !== 'CANCEL_EXECUTION' ||
      typeof value.operationId !== 'string' || !UUID.test(value.operationId) ||
      value.operationId !== expectedOperationId ||
      typeof value.controlId !== 'string' ||
      typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt)) ||
      typeof value.reason !== 'string' || !CODE.test(value.reason) ||
      `${value.controlId}.json` !== name) {
      throw fault('MAILBOX_CORRUPT', 'Control intent is invalid')
    }
    const digest = hex64(value.controlDigest, 'control controlDigest')
    if (sha(digestless(value, 'controlDigest')) !== digest) {
      throw fault('MAILBOX_CORRUPT', 'Control intent digest mismatch')
    }
    return value as unknown as ControlIntent
  }

  private receiptDir(operationId: string): string {
    return this.contained(join(this.root, 'receipts', this.orderedId(operationId, 'operationId')))
  }

  /**
   * Publishes a validated receipt, but only after publish-side binding: the
   * operation must have a published Request and a CLAIMED admission carrying
   * the same workerRunId, and the receipt must pass the full cross-file
   * validation against that Request (including image dimensions). This keeps
   * a receipt that does not belong to a legitimate execution from occupying
   * the immutable final file name. Nothing is ever auto-created (no Request,
   * no CLAIMED admission) and a legal UNKNOWN_OUTCOME is not a failure. An
   * identical republish stays idempotent; different content conflicts.
   */
  publishReceipt(receipt: ImageWorkerReceipt): { receiptId: string } {
    // Existing independent protocol validation (structure, digests, lifecycle).
    const validated = validateImageReceipt(receipt)
    const bytes = canonicalJson(validated)
    if (bytes.length > RECEIPT_MAX_JSON_BYTES) throw fault('MAILBOX_CONFLICT', 'Receipt exceeds the JSON size limit')
    this.check()
    // Publish-side cross-file binding: request must exist and agree fully.
    const request = this.readRequest(validated.operationId)
    if (!request) throw fault('MAILBOX_CONFLICT', 'Receipt cannot bind to a published request')
    try {
      validateImageReceipt(validated, request)
    } catch (error) {
      throw error instanceof WorkerFault && error.code === 'PROTOCOL_INVALID'
        ? fault('MAILBOX_CONFLICT', 'Receipt does not bind to the published request', error)
        : error instanceof WorkerFault ? error : fault('MAILBOX_CORRUPT', 'Receipt binding failed', error)
    }
    // The admission must have actually CLAIMED the operation for this worker,
    // and it must have claimed this very request: the admission's request
    // digest has to agree with the published request's.
    const admission = this.readAdmission(validated.operationId)
    if (!admission || admission.decision !== 'CLAIMED' || admission.workerRunId !== validated.workerRunId) {
      throw fault('MAILBOX_CONFLICT', 'Receipt workerRunId does not match the CLAIMED admission')
    }
    if (admission.requestDigest !== request.requestDigest) {
      throw fault('MAILBOX_CONFLICT', 'Admission requestDigest does not match the published request')
    }
    // Only after full binding: create the receipt directory and publish.
    const dir = this.receiptDir(validated.operationId)
    try { fs.mkdirSync(dir, { mode: 0o700 }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw fault('MAILBOX_PATH_UNSAFE', 'Receipt directory could not be created', error)
      }
      this.directory(dir)
    }
    this.publicationBytes(dir, `${validated.receiptId}.json`, bytes, RECEIPT_MAX_JSON_BYTES,
      value => { validateImageReceipt(value) })
    return { receiptId: validated.receiptId }
  }

  /**
   * Reads a Receipt only after full cross-file identity binding (6.3.2-A):
   * the loaded Receipt is validated against the published Request with the
   * protocol validator (requestId, operationId, workerRunId, requestDigest,
   * protocolDigest and image dimensions), a CLAIMED admission must exist and
   * carry the same workerRunId, and the file name must match the internal
   * receiptId (the file name is never trusted on its own, and a mismatch is
   * never silently repaired). A Receipt that cannot bind is never returned as
   * a valid completed result.
   */
  readReceipt(operationId: string, receiptId: string): ImageWorkerReceipt | null {
    this.check()
    const final = this.contained(join(this.receiptDir(operationId),
      `${this.orderedId(receiptId, 'receiptId')}.json`))
    if (this.isAbsent(final)) return null
    // Binding requires the published request; without it a receipt is not a
    // valid result, whatever its own digest says.
    const request = this.readRequest(operationId)
    if (!request) throw fault('MAILBOX_CONFLICT', 'Receipt cannot bind to a published request')
    const receipt: ImageWorkerReceipt = (() => {
      try {
        const { value } = this.finalJson(final, RECEIPT_MAX_JSON_BYTES, 'receipt')
        return validateImageReceipt(value, request)
      } catch (error) {
        throw error instanceof WorkerFault && error.code === 'PROTOCOL_INVALID'
          ? fault('MAILBOX_CONFLICT', 'Receipt does not bind to the published request', error)
          : error instanceof WorkerFault ? error : fault('MAILBOX_CORRUPT', 'Receipt cannot be read', error)
      }
    })()
    if (receipt.operationId !== operationId) {
      throw fault('MAILBOX_CORRUPT', 'Receipt operationId does not match its directory')
    }
    // The file name is not an identity: the internal receiptId must agree.
    if (receipt.receiptId !== receiptId) {
      throw fault('MAILBOX_CORRUPT', 'Receipt receiptId does not match its file name')
    }
    const admission = this.readAdmission(operationId)
    if (!admission || admission.decision !== 'CLAIMED' || admission.workerRunId !== receipt.workerRunId) {
      throw fault('MAILBOX_CONFLICT', 'Receipt workerRunId does not match the CLAIMED admission')
    }
    // Read-side binding is independent of publish-side checks: the admission
    // must have claimed exactly this request (historical or external state
    // may disagree even when the receipt itself is self-consistent).
    if (admission.requestDigest !== request.requestDigest) {
      throw fault('MAILBOX_CONFLICT', 'Admission requestDigest does not match the published request')
    }
    return receipt
  }
}
