import * as fs from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { WorkerFault } from './contracts'
import type { RequestResult, WorkerReport } from './contracts'

const MAX_RECORD = 1024 * 1024
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const fail = (code = 'EVIDENCE_INVALID'): never => {
  throw new WorkerFault(code, 'Technical evidence is unavailable or unsafe; evidence retained')
}
const uid = () => process.getuid?.() ?? fail()
type ExecutionResult = RequestResult & { executionConfigDigest?: string }

/** Technical execution evidence only: no business persistence or Asset import. */
export class EvidenceStore {
  private ready = false
  private frozen = false
  private run: string | null = null
  private runId: string | null = null
  private owned = new Map<string, string>()

  constructor(private readonly root: string) {}

  private directory(path: string, privateMode = true): void {
    const stat = fs.lstatSync(path)
    if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (stat.uid !== uid() && (privateMode || stat.uid !== 0)) ||
      (stat.mode & (privateMode ? 0o077 : 0o022))) fail()
  }

  private syncDirectory(path: string): void {
    this.directory(path)
    const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  }

  initialize(): void {
    if (this.ready) return
    if (process.platform === 'win32' || !isAbsolute(this.root) ||
      resolve(this.root) !== this.root || this.root === parse(this.root).root) fail()
    // Never follow a symlink, even in an ancestor. Shared writable ancestors
    // (including /tmp) are not a trusted evidence namespace.
    const chain: string[] = []
    for (let p = this.root; ; p = dirname(p)) {
      chain.unshift(p)
      if (p === dirname(p)) break
    }
    for (const p of chain) {
      try { this.directory(p, p === this.root) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        fs.mkdirSync(p, { mode: 0o700 })
        this.directory(p)
        const parent = dirname(p)
        const fd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
        try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      }
    }
    for (const name of ['operations', 'runs']) {
      const path = join(this.root, name)
      try { fs.mkdirSync(path, { mode: 0o700 }) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      this.directory(path)
      this.syncDirectory(path)
    }
    this.syncDirectory(this.root)
    this.ready = true
  }

  private check(write = false): void {
    if (!this.ready) fail('EVIDENCE_NOT_INITIALIZED')
    if (write && this.frozen) fail('EVIDENCE_UNKNOWN')
    // Revalidate the namespace before each operation.
    for (let p = this.root; ; p = dirname(p)) {
      this.directory(p, p === this.root)
      if (p === dirname(p)) break
    }
    this.directory(join(this.root, 'operations'))
    this.directory(join(this.root, 'runs'))
    if (this.run) this.directory(this.run)
  }

  claimRun(workerRunId: string): void {
    this.check(true)
    if (this.run || !workerRunId) fail('RUN_ALREADY_CLAIMED')
    const path = join(this.root, 'runs', `${hash(workerRunId)}-${randomUUID()}`)
    fs.mkdirSync(path, { mode: 0o700 })
    this.run = path
    this.runId = workerRunId
    this.syncDirectory(path)
    this.syncDirectory(dirname(path))
  }

  get runDirectory(): string {
    this.check()
    return this.run ?? fail('RUN_NOT_CLAIMED')
  }

  private operationPath(operationId: string): string {
    if (!operationId || typeof operationId !== 'string') fail()
    return join(this.root, 'operations', hash(operationId))
  }

  private readPrivate(path: string, limit: number): Buffer {
    const before = fs.lstatSync(path)
    if (!before.isFile() || before.isSymbolicLink() || before.uid !== uid() ||
      (before.mode & 0o077) || before.nlink !== 1 || before.size > limit) fail()
    const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const stat = fs.fstatSync(fd)
      if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino ||
        stat.uid !== uid() || (stat.mode & 0o077) || stat.nlink !== 1 || stat.size > limit) fail()
      const bytes = Buffer.alloc(stat.size)
      let offset = 0
      while (offset < bytes.length) {
        const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset)
        if (!n) fail()
        offset += n
      }
      if (fs.readSync(fd, Buffer.alloc(1), 0, 1, offset) !== 0) fail()
      const after = fs.fstatSync(fd)
      if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) fail()
      return bytes
    } finally { fs.closeSync(fd) }
  }

  private exclusive(path: string, bytes: Buffer): void {
    const fd = fs.openSync(path, fs.constants.O_WRONLY | fs.constants.O_CREAT |
      fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)
    try {
      let offset = 0
      while (offset < bytes.length) {
        const n = fs.writeSync(fd, bytes, offset, bytes.length - offset, offset)
        if (n <= 0) fail()
        offset += n
      }
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    if (hash(this.readPrivate(path, bytes.length)) !== hash(bytes)) fail()
    this.syncDirectory(dirname(path))
  }

  private decode(bytes: Buffer, operationId: string): RequestResult {
    let value: ExecutionResult
    try { value = JSON.parse(bytes.toString('utf8')) as ExecutionResult } catch { return fail() }
    if (!value || value.operationId !== operationId || typeof value.workerRunId !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.requestDigest) ||
      (Object.hasOwn(value, 'executionConfigDigest') &&
        (typeof value.executionConfigDigest !== 'string' || !/^[a-f0-9]{64}$/.test(value.executionConfigDigest))) ||
      !['NOT_SUBMITTED', 'UNKNOWN_OUTCOME', 'FAILED', 'SUCCEEDED'].includes(value.outcome) ||
      !['NOT_SENT', 'MAY_HAVE_BEEN_SENT', 'RESPONSE_RECEIVED'].includes(value.submission) ||
      typeof value.startedAt !== 'string' || !Number.isFinite(Date.parse(value.startedAt)) ||
      !(value.endedAt === null || (typeof value.endedAt === 'string' && Number.isFinite(Date.parse(value.endedAt)))) ||
      !(value.enginePid === null || Number.isSafeInteger(value.enginePid)) ||
      !Number.isFinite(value.durationMs) || value.durationMs < 0 ||
      !(value.httpStatus === null || (Number.isInteger(value.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599)) ||
      !(value.responsePath === null || (typeof value.responsePath === 'string' && isAbsolute(value.responsePath))) ||
      !(value.responseSha256 === null || /^[a-f0-9]{64}$/.test(value.responseSha256)) ||
      !(value.error === null || (typeof value.error?.code === 'string' && typeof value.error?.message === 'string')) ||
      (value.outcome === 'NOT_SUBMITTED' && value.submission !== 'NOT_SENT') ||
      (value.outcome !== 'NOT_SUBMITTED' && value.submission === 'NOT_SENT') ||
      (value.outcome === 'SUCCEEDED' && (!value.image || value.submission !== 'RESPONSE_RECEIVED' || value.httpStatus !== 200)) ||
      (value.image !== null && (!value.image || value.image.mimeType !== 'image/png' ||
        typeof value.image.path !== 'string' || !isAbsolute(value.image.path) ||
        !/^[a-f0-9]{64}$/.test(value.image.sha256) || !/^[a-f0-9]{64}$/.test(value.image.pixelSha256) ||
        !Number.isSafeInteger(value.image.sizeBytes) || value.image.sizeBytes <= 0 ||
        !Number.isSafeInteger(value.image.width) || value.image.width <= 0 ||
        !Number.isSafeInteger(value.image.height) || value.image.height <= 0))) fail()
    return value
  }

  readOperation(operationId: string): RequestResult | null {
    this.check()
    const path = this.operationPath(operationId)
    try { this.directory(path) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    // A claimed directory without a readable snapshot is NOT an absent operation.
    try {
      const bytes = this.readPrivate(join(path, 'snapshot.json'), MAX_RECORD)
      // An independently durable, immutable content-addressed revision lets us
      // reject corruption even when damaged JSON still happens to parse.
      const revision = this.readPrivate(join(path, `record-${hash(bytes)}.json`), MAX_RECORD)
      if (!bytes.equals(revision)) fail()
      return this.decode(bytes, operationId)
    }
    catch (error) { throw new WorkerFault('EVIDENCE_INVALID', 'Operation evidence cannot be read; do not resubmit', { cause: error }) }
  }

  reserveOperation(operationId: string, requestDigest: string, initial: RequestResult): void {
    this.check(true)
    if (!this.run || initial.workerRunId !== this.runId || initial.operationId !== operationId || initial.requestDigest !== requestDigest ||
      initial.outcome !== 'NOT_SUBMITTED' || initial.submission !== 'NOT_SENT') fail()
    const bytes = Buffer.from(JSON.stringify(initial))
    if (bytes.length > MAX_RECORD) fail()
    this.decode(bytes, operationId)
    const path = this.operationPath(operationId)
    // Durable exclusive claim across ALL runs. Never remove even on failure.
    try { fs.mkdirSync(path, { mode: 0o700 }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        this.readOperation(operationId) // corrupt existing claims fail closed
        fail('OPERATION_ALREADY_EXISTS')
      }
      throw error
    }
    this.syncDirectory(dirname(path))
    this.exclusive(join(path, `record-${hash(bytes)}.json`), bytes)
    this.exclusive(join(path, 'initial.json'), bytes)
    this.exclusive(join(path, 'snapshot.json'), bytes)
    this.owned.set(operationId, bytes.toString('utf8'))
  }

  saveOperation(result: RequestResult): void {
    try { this.commitOperation(result) } catch (error) {
      this.frozen = true
      throw new WorkerFault('EVIDENCE_UNKNOWN', 'Evidence commit could not be confirmed; store frozen and evidence retained', { cause: error })
    }
  }

  private commitOperation(result: RequestResult): void {
    this.check(true)
    const prior = this.owned.get(result.operationId)
    if (!prior) fail('OPERATION_NOT_OWNED')
    const path = this.operationPath(result.operationId)
    this.directory(path)
    const disk = this.readPrivate(join(path, 'snapshot.json'), MAX_RECORD).toString('utf8')
    if (disk !== prior) fail('EVIDENCE_CONFLICT')
    const previous = this.decode(Buffer.from(disk), result.operationId) as ExecutionResult
    if (previous.endedAt !== null || previous.requestDigest !== result.requestDigest ||
      previous.workerRunId !== result.workerRunId || previous.startedAt !== result.startedAt ||
      (previous.executionConfigDigest !== undefined &&
        previous.executionConfigDigest !== (result as ExecutionResult).executionConfigDigest) ||
      (previous.submission !== 'NOT_SENT' && result.submission === 'NOT_SENT')) fail('EVIDENCE_CONFLICT')
    const bytes = Buffer.from(JSON.stringify(result))
    if (bytes.length > MAX_RECORD) fail()
    this.decode(bytes, result.operationId)
    const temp = join(path, `revision-${randomUUID()}.json`)
    this.exclusive(temp, bytes)
    const record = join(path, `record-${hash(bytes)}.json`)
    try { this.exclusive(record, bytes) } catch (error) {
      // A no-op save may already have this immutable revision. Never overwrite.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' ||
        !this.readPrivate(record, MAX_RECORD).equals(bytes)) throw error
    }
    // Keep an immutable revision as well as the mutable atomic pointer.
    this.exclusive(join(path, `history-${randomUUID()}.json`), bytes)
    try {
      fs.renameSync(temp, join(path, 'snapshot.json'))
      this.syncDirectory(path)
      if (!this.readPrivate(join(path, 'snapshot.json'), MAX_RECORD).equals(bytes)) fail()
    } catch (error) {
      this.frozen = true
      throw new WorkerFault('EVIDENCE_UNKNOWN', 'Evidence commit is uncertain; store frozen and evidence retained', { cause: error })
    }
    this.owned.set(result.operationId, bytes.toString('utf8'))
  }

  writeEvidence(name: string, bytes: Buffer): string {
    this.check(true)
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/.test(name)) fail()
    const path = join(this.runDirectory, name)
    try { this.exclusive(path, bytes) } catch (error) {
      this.frozen = true
      throw new WorkerFault('EVIDENCE_UNKNOWN', 'Evidence file could not be confirmed; store frozen and evidence retained', { cause: error })
    }
    return path
  }

  saveReport(report: WorkerReport): string {
    if (report.workerRunId !== this.runId) fail()
    return this.writeEvidence('report.json', Buffer.from(JSON.stringify(report)))
  }
}
