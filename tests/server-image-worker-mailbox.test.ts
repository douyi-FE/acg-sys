import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fork } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { Mailbox } from '../apps/server/src/image-worker/mailbox'
import {
  REQUEST_MAX_JSON_BYTES, buildImageRequest, buildImageReceipt, canonicalJson,
} from '../apps/server/src/image-worker/protocol'
import { WorkerFault } from '../apps/server/src/image-worker/contracts'
import type { ImageWorkerReceipt, ImageWorkerRequest } from '../apps/server/src/image-worker/protocol'

// Real filesystem IO; keep the namespace spreadable so fs-level fault
// injection below intercepts the very syscalls the Mailbox issues.
vi.mock('node:fs', async importOriginal => ({ ...await importOriginal<typeof import('node:fs')>() }))

const roots: string[] = []
const children: ChildProcess[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>(resolve => { child.once('exit', () => resolve()); child.kill() })
    }
  }
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})
function temporary() {
  // Private directory under a trusted home, NOT the shared /tmp namespace.
  const root = fs.mkdtempSync(join(homedir(), '.image-mailbox-test-'))
  fs.chmodSync(root, 0o700)
  roots.push(root)
  return root
}
const REQUEST_ID = '11111111-1111-4111-8111-111111111111'
const OPERATION_ID = '22222222-2222-4222-8222-222222222222'
const RECEIPT_ID = '33333333-3333-4333-8333-333333333333'
const DIGEST = 'ab'.repeat(32)
function request(operationId = OPERATION_ID): ImageWorkerRequest {
  return buildImageRequest({
    requestId: REQUEST_ID, operationId, workerRunId: 'run-one',
    createdAt: '2026-12-04T00:00:00.000Z', engineProfile: 'locmodel-sdxl/v1',
    image: { width: 64, height: 64 }, prompt: 'mailbox smoke prompt',
    negativePrompt: '', output: { format: 'png' },
  })
}
function mailboxAt(root = temporary()) {
  const mailbox = new Mailbox(root)
  mailbox.initialize()
  return mailbox
}
const code = (run: () => unknown): string => {
  try { run(); return 'NO_THROW' } catch (error) { return (error as WorkerFault).code }
}

describe('mailbox initialize and path safety', () => {
  it('constructor does no IO; initialize rejects unsafe roots', () => {
    const spy = vi.spyOn(fs, 'lstatSync')
    expect(() => new Mailbox('/does/not/exist').readRequest(OPERATION_ID)).toThrow()
    spy.mockRestore()
    expect(() => mailboxAt('/' as string)).toThrow()
    expect(() => new Mailbox('relative').initialize()).toThrow()
    const root = temporary()
    const link = join(root, 'link')
    fs.symlinkSync(root, link)
    expect(() => new Mailbox(join(link, 'mailbox')).initialize()).toThrow()
    fs.mkdirSync(join(root, 'shared'), { mode: 0o777 })
    fs.chmodSync(join(root, 'shared'), 0o777)
    expect(() => new Mailbox(join(root, 'shared')).initialize()).toThrow()
    fs.chmodSync(root, 0o750)
    expect(() => new Mailbox(root).initialize()).toThrow()
    fs.chmodSync(root, 0o700)
  })

  it('creates private section directories with 0700 and no symlinks', () => {
    const root = temporary()
    mailboxAt(root)
    for (const section of ['requests', 'admissions', 'controls', 'receipts']) {
      const stat = fs.statSync(join(root, section))
      expect(stat.mode & 0o777).toBe(0o700)
    }
    expect(fs.statSync(root).mode & 0o777).toBe(0o700)
  })

  it('refuses non-UUID operation ids before any path is built', () => {
    const mailbox = mailboxAt()
    expect(code(() => mailbox.readRequest('../../etc/passwd'))).toBe('MAILBOX_PATH_UNSAFE')
    expect(code(() => mailbox.readRequest('../sibling'))).toBe('MAILBOX_PATH_UNSAFE')
    expect(code(() => mailbox.readRequest('short'))).toBe('MAILBOX_PATH_UNSAFE')
    expect(code(() => mailbox.claimAdmission('../../x', DIGEST, 'run-one'))).toBe('MAILBOX_PATH_UNSAFE')
  })
})

describe('mailbox request publication', () => {
  it('publishes and reads back a canonical 0600 request under its operation id', () => {
    const root = temporary(), mailbox = mailboxAt(root), message = request()
    mailbox.publishRequest(message)
    const path = join(root, 'requests', `${message.operationId}.json`)
    const bytes = fs.readFileSync(path)
    expect(fs.statSync(path).mode & 0o777).toBe(0o600)
    expect(canonicalJson(message).equals(bytes)).toBe(true)
    expect(mailbox.readRequest(message.operationId)).toEqual(message)
    // All published files are canonical key-sorted JSON on disk.
    expect(JSON.stringify(JSON.parse(bytes.toString('utf8')))).toBe(bytes.toString('utf8'))
  })

  it('re-publishing the same request is idempotent; different content conflicts', () => {
    const root = temporary(), mailbox = mailboxAt(root), message = request()
    mailbox.publishRequest(message)
    const before = fs.readFileSync(join(root, 'requests', `${message.operationId}.json`))
    mailbox.publishRequest(message)
    expect(fs.readFileSync(join(root, 'requests', `${message.operationId}.json`)).equals(before)).toBe(true)
    expect(() => mailbox.publishRequest(buildImageRequest({ ...request(), prompt: 'changed' })))
      .toThrow(expect.objectContaining({ code: 'MAILBOX_CONFLICT' }))
    expect(fs.readFileSync(join(root, 'requests', `${message.operationId}.json`)).equals(before)).toBe(true)
  })

  it('concurrent identical publishes converge; concurrent different content yields one file', async () => {
    const root = temporary(), mailbox = mailboxAt(root)
    await Promise.all([mailbox.publishRequest(request()), mailbox.publishRequest(request())])
    expect(fs.readdirSync(join(root, 'requests'))).toEqual([`${OPERATION_ID}.json`])
    expect(mailbox.readRequest(OPERATION_ID)).toEqual(request())
    await Promise.allSettled([
      Promise.resolve().then(() => mailbox.publishRequest(request())),
      Promise.resolve().then(() => mailbox.publishRequest(buildImageRequest({ ...request(), prompt: 'racer' }))),
    ])
    expect(fs.readdirSync(join(root, 'requests'))).toEqual([`${OPERATION_ID}.json`])
    expect(mailbox.readRequest(OPERATION_ID)!.prompt).toBe('mailbox smoke prompt')
  })

  it('an existing unreadable final file blocks instead of being overwritten', () => {
    const root = temporary(), mailbox = mailboxAt(root), message = request()
    const path = join(root, 'requests', `${message.operationId}.json`)
    fs.writeFileSync(path, '{"operationId":', { mode: 0o600 })
    expect(() => mailbox.publishRequest(message)).toThrow()
    expect(fs.readFileSync(path, 'utf8')).toBe('{"operationId":')
    expect(() => mailbox.readRequest(message.operationId))
      .toThrow(expect.objectContaining({ code: 'MAILBOX_CORRUPT' }))
  })

  it('absent reads are null; symlinked, non-regular, wide-mode and oversized finals fail closed', () => {
    const root = temporary(), mailbox = mailboxAt(root)
    expect(mailbox.readRequest(OPERATION_ID)).toBeNull()
    const path = join(root, 'requests', `${OPERATION_ID}.json`)
    mailbox.publishRequest(request())
    const target = join(root, 'evil.json')
    fs.writeFileSync(target, '{}', { mode: 0o600 })
    fs.unlinkSync(path); fs.symlinkSync(target, path)
    expect(() => mailbox.readRequest(OPERATION_ID)).toThrow()
    fs.unlinkSync(path)
    fs.mkdirSync(path, { mode: 0o700 })
    expect(() => mailbox.readRequest(OPERATION_ID)).toThrow()
    fs.rmdirSync(path)
    mailbox.publishRequest(request())
    fs.chmodSync(path, 0o644)
    expect(() => mailbox.readRequest(OPERATION_ID)).toThrow()
    fs.chmodSync(path, 0o600)
    fs.truncateSync(path, REQUEST_MAX_JSON_BYTES + 1)
    const read = vi.spyOn(fs, 'readSync')
    expect(() => mailbox.readRequest(OPERATION_ID)).toThrow()
    expect(read).not.toHaveBeenCalled() // size limit rejects before any FD read
  })

  it('never consumes temp files, and a half-written temp does not become a request', () => {
    const root = temporary(), mailbox = mailboxAt(root)
    fs.writeFileSync(join(root, 'requests', '.mailbox-temp-half-written'),
      '{"operationId":"22222222-2222-4222-8222-222222222222","requestId":"11111111-1111-4111-8111-111111111111"', { mode: 0o600 })
    expect(mailbox.readRequest(OPERATION_ID)).toBeNull()
    mailbox.publishRequest(request())
    expect(fs.existsSync(join(root, 'requests', '.mailbox-temp-half-written'))).toBe(true)
    expect(mailbox.readRequest(OPERATION_ID)).toEqual(request())
  })
})

describe('mailbox fault injection — real syscall interception', () => {
  it('temp-file fsync failure aborts publish, leaves no final file, retry succeeds', () => {
    const root = temporary(), mailbox = mailboxAt(root), message = request()
    let fileFsyncCalls = 0
    const sync = fs.fsyncSync
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd: number) => {
      if (!fs.fstatSync(fd).isDirectory()) { fileFsyncCalls++; throw new Error('injected fsync failure') }
      return sync(fd)
    })
    expect(() => mailbox.publishRequest(message)).toThrow(/injected fsync failure/)
    expect(fileFsyncCalls).toBeGreaterThan(0) // the fault branch really executed
    vi.restoreAllMocks()
    expect(fs.readdirSync(join(root, 'requests'))).toEqual([]) // temp removed, no final
    expect(mailbox.readRequest(OPERATION_ID)).toBeNull()
    mailbox.publishRequest(message)
    expect(mailbox.readRequest(OPERATION_ID)).toEqual(message)
  })

  it('readback failure aborts publish with no final file and no residue', () => {
    const root = temporary(), mailbox = mailboxAt(root), message = request()
    let readCalls = 0
    vi.spyOn(fs, 'readSync').mockImplementation(((() => {
      readCalls++
      throw new Error('injected readback failure')
    }) as unknown as typeof fs.readSync))
    expect(() => mailbox.publishRequest(message)).toThrow(/injected readback failure/)
    expect(readCalls).toBeGreaterThan(0)
    vi.restoreAllMocks()
    expect(fs.readdirSync(join(root, 'requests'))).toEqual([])
  })

  it('short writes are completed loop-wise and the file still verifies', () => {
    const root = temporary(), mailbox = mailboxAt(root), message = request()
    const original = fs.writeSync
    const writes: number[] = []
    vi.spyOn(fs, 'writeSync').mockImplementation(((fd: number, bytes: Buffer, offset: number, length: number, position: number) => {
      const written = original(fd, bytes, offset, Math.min(3, length), position)
      writes.push(written)
      return written
    }) as typeof fs.writeSync)
    mailbox.publishRequest(message)
    vi.restoreAllMocks()
    expect(writes.length).toBeGreaterThan(1) // genuinely short-written
    expect(mailbox.readRequest(OPERATION_ID)).toEqual(message)
  })

  it('parent-dir fsync uncertainty after link leaves a complete final file; retry is idempotent', () => {
    const root = temporary(), mailbox = mailboxAt(root), message = request()
    let dirFsyncAfterLink = 0
    const sync = fs.fsyncSync
    let fileFsynced = false
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd: number) => {
      if (fs.fstatSync(fd).isDirectory()) {
        if (fileFsynced) { dirFsyncAfterLink++; throw new Error('injected parent fsync failure') }
        return sync(fd)
      }
      fileFsynced = true
      return sync(fd)
    })
    expect(() => mailbox.publishRequest(message)).toThrow(/injected parent fsync failure/)
    expect(dirFsyncAfterLink).toBeGreaterThan(0)
    vi.restoreAllMocks()
    // The final file was linked before the fault: complete, private, readable.
    const path = join(root, 'requests', `${OPERATION_ID}.json`)
    expect(fs.statSync(path).mode & 0o777).toBe(0o600)
    expect(mailbox.readRequest(OPERATION_ID)).toEqual(message)
    mailbox.publishRequest(message) // idempotent, never overwrites
    expect(fs.readdirSync(join(root, 'requests'))).toEqual([`${OPERATION_ID}.json`])
  })

  it('a crash left temp+final links: readers fail closed, never auto-delete, recovery is manual', () => {
    const root = temporary(), mailbox = mailboxAt(root), message = request()
    mailbox.publishRequest(message)
    const path = join(root, 'requests', `${OPERATION_ID}.json`)
    const residue = join(root, 'requests', `.mailbox-temp-residue`)
    fs.linkSync(path, residue) // simulate the publisher dying before unlink
    const before = fs.readFileSync(path)
    expect(() => mailbox.readRequest(OPERATION_ID)).toThrow()
    expect(fs.readFileSync(path).equals(before)).toBe(true) // untouched
    expect(fs.existsSync(residue)).toBe(true) // never auto-removed by readers
    fs.unlinkSync(residue) // manual reconciliation
    expect(mailbox.readRequest(OPERATION_ID)).toEqual(message)
  })
})

describe('mailbox admission arbitration', () => {
  it('one immutable decision; later claims and cancels only read it', () => {
    const root = temporary(), mailbox = mailboxAt(root)
    const decisionDir = join(root, 'admissions', OPERATION_ID)
    const claim = mailbox.claimAdmission(OPERATION_ID, DIGEST, 'run-one')
    expect(claim.decision).toBe('CLAIMED')
    expect(claim.workerRunId).toBe('run-one')
    const files = () => fs.readdirSync(decisionDir)
    const bytes = () => fs.readFileSync(join(decisionDir, 'decision.json'))
    const snapshot = { files: files(), bytes: bytes() }
    expect(mailbox.claimAdmission(OPERATION_ID, DIGEST, 'run-two').workerRunId).toBe('run-one')
    expect(mailbox.cancelAdmission(OPERATION_ID, DIGEST, 'USER_CANCEL').decision).toBe('CLAIMED')
    expect(files()).toEqual(snapshot.files)
    expect(bytes().equals(snapshot.bytes)).toBe(true)
    expect(mailbox.readAdmission(OPERATION_ID)).toEqual(claim)
    // Nothing ever deletes the decision, even implicitly.
    mailbox.publishControlIntent(OPERATION_ID, 'USER_CANCEL')
    expect(files()).toEqual(snapshot.files)
  })

  it('sequential claim/cancel race: the first decision wins permanently', () => {
    const mailbox = mailboxAt()
    const cancelled = mailbox.cancelAdmission(OPERATION_ID, DIGEST, 'SUPERSEDED')
    expect(cancelled.decision).toBe('CANCELLED_BEFORE_CLAIM')
    expect(cancelled.reason).toBe('SUPERSEDED')
    const late = mailbox.claimAdmission(OPERATION_ID, DIGEST, 'run-late')
    expect(late.decision).toBe('CANCELLED_BEFORE_CLAIM')
    expect(late.workerRunId).toBeUndefined()
  })

  it('half decisions block claims and reads instead of being reset', () => {
    const root = temporary(), mailbox = mailboxAt(root)
    const dir = join(root, 'admissions', OPERATION_ID)
    fs.mkdirSync(dir, { mode: 0o700 }) // crashed before any decision content
    const t0 = Date.now()
    expect(code(() => mailbox.claimAdmission(OPERATION_ID, DIGEST, 'run-one'))).toBe('MAILBOX_CONFLICT')
    expect(Date.now() - t0).toBeGreaterThanOrEqual(400) // waited out live publishers
    expect(code(() => mailbox.readAdmission(OPERATION_ID))).toBe('MAILBOX_CORRUPT')
    expect(fs.readdirSync(dir)).toEqual([]) // still empty, never reset
    // A truncated decision file is damage, not absence: blocked immediately.
    fs.writeFileSync(join(dir, 'decision.json'), '{"decision":"CLAIMED","operationId":"22222222', { mode: 0o600 })
    expect(code(() => mailbox.claimAdmission(OPERATION_ID, DIGEST, 'run-one'))).toBe('MAILBOX_CORRUPT')
    // A structurally valid decision with a wrong digest is rejected.
    const forged = {
      schemaVersion: 'locmodel-image-worker-protocol/v1', operationId: OPERATION_ID,
      requestDigest: DIGEST, decision: 'CLAIMED', decidedAt: '2026-12-04T00:00:00.000Z',
      workerRunId: 'run-one', admissionDigest: '0'.repeat(64),
    }
    fs.writeFileSync(join(dir, 'decision.json'), canonicalJson(forged), { mode: 0o600 })
    expect(code(() => mailbox.claimAdmission(OPERATION_ID, DIGEST, 'run-one'))).toBe('MAILBOX_CORRUPT')
    expect(code(() => mailbox.readAdmission(OPERATION_ID))).toBe('MAILBOX_CORRUPT')
  })

  it('absent admission reads as null', () => {
    const mailbox = mailboxAt()
    expect(mailbox.readAdmission(OPERATION_ID)).toBeNull()
  })

  it('an admission binds to its request digest: same digest is idempotent, different conflicts', () => {
    const mailbox = mailboxAt()
    const first = mailbox.claimAdmission(OPERATION_ID, DIGEST, 'run-one')
    // Same operation + same digest: idempotent read of the same decision.
    expect(mailbox.claimAdmission(OPERATION_ID, DIGEST, 'run-two').workerRunId).toBe('run-one')
    // Same operation + different digest: never reused as a success result.
    const other = 'cd'.repeat(32)
    expect(code(() => mailbox.claimAdmission(OPERATION_ID, other, 'run-two'))).toBe('MAILBOX_CONFLICT')
    expect(code(() => mailbox.cancelAdmission(OPERATION_ID, other, 'USER_CANCEL'))).toBe('MAILBOX_CONFLICT')
    expect(mailbox.readAdmission(OPERATION_ID)).toEqual(first)
  })

  it('rejects a decision whose operationId does not match its directory name', () => {
    const root = temporary(), mailbox = mailboxAt(root)
    const source = mailbox.claimAdmission(OPERATION_ID, DIGEST, 'run-one')
    const bytes = fs.readFileSync(join(root, 'admissions', OPERATION_ID, 'decision.json'))
    const other = '77777777-7777-4777-8777-777777777777'
    fs.mkdirSync(join(root, 'admissions', other), { mode: 0o700 })
    fs.writeFileSync(join(root, 'admissions', other, 'decision.json'), bytes, { mode: 0o600 })
    // The copied decision claims a different operationId than the directory name.
    expect(code(() => mailbox.readAdmission(other))).toBe('MAILBOX_CORRUPT')
    expect(code(() => mailbox.claimAdmission(other, DIGEST, 'run-two'))).toBe('MAILBOX_CORRUPT')
    expect(mailbox.readAdmission(OPERATION_ID)).toEqual(source)
  })
})

describe('mailbox control intents and receipts', () => {
  it('publishes immutable cancel intents that are intents, not cancellations', () => {
    const root = temporary(), mailbox = mailboxAt(root)
    const first = mailbox.publishControlIntent(OPERATION_ID, 'USER_CANCEL')
    const second = mailbox.publishControlIntent(OPERATION_ID, 'WORKER_LOST')
    expect(first.state).toBe('INTENT_PUBLISHED')
    expect(second.controlId).not.toBe(first.controlId)
    const intents = mailbox.readControlIntents(OPERATION_ID)
    expect([...intents.map(intent => intent.reason)].sort()).toEqual(['USER_CANCEL', 'WORKER_LOST'])
    // Temp-named files are never matched or parsed.
    fs.writeFileSync(join(root, 'controls', OPERATION_ID, '.mailbox-temp-x'), 'garbage', { mode: 0o600 })
    expect(mailbox.readControlIntents(OPERATION_ID)).toHaveLength(2)
    // Tampering with a published intent fails closed.
    const path = join(root, 'controls', OPERATION_ID, `${first.controlId}.json`)
    const bytes = fs.readFileSync(path)
    fs.writeFileSync(path, bytes.toString('utf8').replace('USER_CANCEL', 'USER_CANCELX'), { mode: 0o600 })
    expect(() => mailbox.readControlIntents(OPERATION_ID)).toThrow()
    fs.writeFileSync(path, bytes)
  })

  it('rejects a control intent whose operationId differs from its directory', () => {
    const root = temporary(), mailbox = mailboxAt(root)
    // A genuinely published intent for another operation must never be
    // readable from this operation's directory, even with a valid digest.
    const other = mailbox.publishControlIntent('88888888-8888-4888-8888-888888888888', 'USER_CANCEL')
    const bytes = fs.readFileSync(join(root, 'controls', '88888888-8888-4888-8888-888888888888', `${other.controlId}.json`))
    fs.mkdirSync(join(root, 'controls', OPERATION_ID), { mode: 0o700 })
    fs.writeFileSync(join(root, 'controls', OPERATION_ID, `${other.controlId}.json`), bytes, { mode: 0o600 })
    expect(code(() => mailbox.readControlIntents(OPERATION_ID))).toBe('MAILBOX_CORRUPT')
    expect(mailbox.readControlIntents('88888888-8888-4888-8888-888888888888'))
      .toHaveLength(1) // home directory of the intent still reads fine
  })

  it('publishes and reads receipts; identical republish is idempotent, altered content conflicts', () => {
    const root = temporary(), mailbox = mailboxAt(root), message = request()
    mailbox.publishRequest(message)
    // readReceipt binds to the published request and the CLAIMED admission.
    mailbox.claimAdmission(message.operationId, message.requestDigest, message.workerRunId)
    const base = {
      receiptId: RECEIPT_ID, requestId: message.requestId, operationId: message.operationId,
      workerRunId: message.workerRunId, outcome: 'FAILED' as const,
      submission: 'RESPONSE_RECEIVED' as const, executionFinished: true,
      startedAt: '2026-12-04T00:00:01.000Z', endedAt: '2026-12-04T00:00:02.000Z', durationMs: 1000,
      enginePid: 4242, httpStatus: 500, engineExit: null,
      requestDigest: message.requestDigest,
      executionConfigDigest: '4'.repeat(64), protocolDigest: message.protocolDigest,
      response: { path: null, bodySha256: null, sizeBytes: null }, image: null, evidence: [],
      error: { code: 'HTTP_STATUS', message: 'no retry' },
    }
    const receipt = buildImageReceipt(base)
    mailbox.publishReceipt(receipt)
    expect(mailbox.readReceipt(message.operationId, RECEIPT_ID)).toEqual(receipt)
    mailbox.publishReceipt(receipt) // idempotent
    expect(mailbox.readReceipt(message.operationId, RECEIPT_ID)).toEqual(receipt)
    const altered = buildImageReceipt({ ...base, outcome: 'SUCCEEDED' as const, httpStatus: 200, image: {
      path: 'offline/x.png', mimeType: 'image/png', sha256: '5'.repeat(64),
      pixelSha256: '6'.repeat(64), sizeBytes: 10, width: 64, height: 64 } })
    expect(() => mailbox.publishReceipt(altered))
      .toThrow(expect.objectContaining({ code: 'MAILBOX_CONFLICT' }))
    expect(mailbox.readReceipt(message.operationId, RECEIPT_ID)!.outcome).toBe('FAILED')
    expect(mailbox.readReceipt(message.operationId, '44444444-4444-4444-8444-444444444444')).toBeNull()
  })

  it('readReceipt refuses any receipt that cannot bind to the request and admission', () => {
    const root = temporary(), mailbox = mailboxAt(root), message = request()
    mailbox.publishRequest(message)
    mailbox.claimAdmission(message.operationId, message.requestDigest, message.workerRunId)
    const base = {
      receiptId: RECEIPT_ID, requestId: message.requestId, operationId: message.operationId,
      workerRunId: message.workerRunId, outcome: 'FAILED' as const,
      submission: 'RESPONSE_RECEIVED' as const, executionFinished: true,
      startedAt: '2026-12-04T00:00:01.000Z', endedAt: '2026-12-04T00:00:02.000Z', durationMs: 1000,
      enginePid: 4242, httpStatus: 500, engineExit: null,
      requestDigest: message.requestDigest,
      executionConfigDigest: '4'.repeat(64), protocolDigest: message.protocolDigest,
      response: { path: null, bodySha256: null, sizeBytes: null }, image: null, evidence: [],
      error: { code: 'HTTP_STATUS', message: 'no retry' },
    }
    const publishRead = (receipt: ImageWorkerReceipt): string => {
      // Since round 3, publishReceipt itself enforces the binding against the
      // request and admission; a rejected publish is a rejected receipt.
      const publishError = code(() => mailbox.publishReceipt(receipt))
      if (publishError !== 'NO_THROW') return publishError
      return code(() => mailbox.readReceipt(receipt.operationId, receipt.receiptId))
    }
    // Receipt cannot reference another request (requestId mismatch).
    expect(publishRead(buildImageReceipt({ ...base, receiptId: '44444444-4444-4444-8444-444444444444',
      requestId: '99999999-9999-4999-8999-999999999999' }))).toBe('MAILBOX_CONFLICT')
    // Receipt cannot reference a different workerRunId than the admission.
    const otherRun = buildImageReceipt({
      ...base, receiptId: '33333333-3333-4333-8333-333333333334', workerRunId: 'run-other',
    })
    expect(publishRead(otherRun)).toBe('MAILBOX_CONFLICT')
    // Receipt digests must match the published request's digests.
    for (const [index, tamper] of [
      (receipt: Record<string, unknown>) => ({ ...receipt, requestDigest: 'cd'.repeat(32) }),
      (receipt: Record<string, unknown>) => ({ ...receipt, protocolDigest: 'ef'.repeat(32) }),
    ].entries()) {
      const receipt = buildImageReceipt(tamper({
        ...base, receiptId: `33333333-3333-4333-8333-33333333333${8 + index}`,
      }) as unknown as typeof base)
      expect(publishRead(receipt)).toBe('MAILBOX_CONFLICT')
    }
    // A receipt published for an operation with NO request at all is not readable.
    const orphan = buildImageReceipt({ ...base,
      receiptId: '33333333-3333-4333-8333-333333333336', operationId: '55555555-5555-4555-8555-555555555555' })
    expect(publishRead(orphan)).toBe('MAILBOX_CONFLICT')
    // With a request but no CLAIMED admission the receipt is not readable.
    const requested = buildImageReceipt({ ...base, receiptId: '33333333-3333-4333-8333-333333333337',
      operationId: '66666666-6666-4666-8666-666666666666',
      requestDigest: 'ef'.repeat(32), protocolDigest: 'cd'.repeat(32) })
    mailbox.publishRequest(request(requested.operationId))
    expect(publishRead(requested)).toBe('MAILBOX_CONFLICT')
  })

  it('readReceipt binds workerRunId and image dimensions; UNKNOWN_OUTCOME stays readable', () => {
    const root = temporary(), mailbox = mailboxAt(root), message = request()
    mailbox.publishRequest(message)
    mailbox.claimAdmission(message.operationId, message.requestDigest, message.workerRunId)
    const base = {
      receiptId: RECEIPT_ID, requestId: message.requestId, operationId: message.operationId,
      workerRunId: message.workerRunId, outcome: 'FAILED' as const,
      submission: 'RESPONSE_RECEIVED' as const, executionFinished: true,
      startedAt: '2026-12-04T00:00:01.000Z', endedAt: '2026-12-04T00:00:02.000Z', durationMs: 1000,
      enginePid: 4242, httpStatus: 500, engineExit: null,
      requestDigest: message.requestDigest,
      executionConfigDigest: '4'.repeat(64), protocolDigest: message.protocolDigest,
      response: { path: null, bodySha256: null, sizeBytes: null }, image: null, evidence: [],
      error: { code: 'HTTP_STATUS', message: 'no retry' },
    }
    const publishRead = (receipt: ImageWorkerReceipt): string => {
      // publishReceipt now rejects unbound receipts; read-side answers the same.
      const publishError = code(() => mailbox.publishReceipt(receipt))
      if (publishError !== 'NO_THROW') return publishError
      return code(() => mailbox.readReceipt(receipt.operationId, receipt.receiptId))
    }
    // workerRunId must agree with the Request (and the admission) as well.
    expect(publishRead(buildImageReceipt({ ...base,
      receiptId: '33333333-3333-4333-8333-333333333341', workerRunId: 'run-other' }))).toBe('MAILBOX_CONFLICT')
    // Claimed image dimensions must equal the Request's generation parameters.
    const succeeded = (width: number, height: number, idLast: number) => buildImageReceipt({
      ...base, receiptId: `33333333-3333-4333-8333-33333333334${idLast}`,
      outcome: 'SUCCEEDED' as const, httpStatus: 200, image: {
        path: 'offline/x.png', mimeType: 'image/png', sha256: '5'.repeat(64),
        pixelSha256: '6'.repeat(64), sizeBytes: 10, width, height },
    })
    expect(publishRead(succeeded(65, 64, 2))).toBe('MAILBOX_CONFLICT') // width differs
    expect(publishRead(succeeded(64, 65, 3))).toBe('MAILBOX_CONFLICT') // height differs
    // A fully bound receipt in a legal non-terminal state keeps reading.
    const unknown = buildImageReceipt({ ...base,
      receiptId: '33333333-3333-4333-8333-333333333344',
      outcome: 'UNKNOWN_OUTCOME' as const, submission: 'MAY_HAVE_BEEN_SENT' as const,
      executionFinished: false, endedAt: null, durationMs: 5, enginePid: 4242, httpStatus: null,
      engineExit: null, response: null, image: null, evidence: [],
      error: { code: 'HTTP_INCOMPLETE', message: 'outcome uncertain' },
    })
    mailbox.publishReceipt(unknown)
    expect(mailbox.readReceipt(message.operationId, unknown.receiptId)).toEqual(unknown)
    expect(mailbox.readReceipt(message.operationId, unknown.receiptId)!.outcome).toBe('UNKNOWN_OUTCOME')
  })

  it('rejects a receipt whose internal receiptId differs from its file name; originals stay intact', () => {
    const root = temporary(), mailbox = mailboxAt(root), message = request()
    mailbox.publishRequest(message)
    mailbox.claimAdmission(message.operationId, message.requestDigest, message.workerRunId)
    const receipt = buildImageReceipt({
      receiptId: RECEIPT_ID, requestId: message.requestId, operationId: message.operationId,
      workerRunId: message.workerRunId, outcome: 'FAILED', submission: 'RESPONSE_RECEIVED',
      executionFinished: true, startedAt: '2026-12-04T00:00:01.000Z',
      endedAt: '2026-12-04T00:00:02.000Z', durationMs: 1000, enginePid: 4242, httpStatus: 500,
      engineExit: null, requestDigest: message.requestDigest,
      executionConfigDigest: '4'.repeat(64), protocolDigest: message.protocolDigest,
      response: { path: null, bodySha256: null, sizeBytes: null }, image: null, evidence: [],
      error: { code: 'HTTP_STATUS', message: 'no retry' },
    })
    mailbox.publishReceipt(receipt)
    const dir = join(root, 'receipts', message.operationId)
    const originalBytes = fs.readFileSync(join(dir, `${receipt.receiptId}.json`))
    // A byte-identical copy under another UUID file name: identity mismatch.
    const stranger = '77777777-7777-4777-8777-777777777777'
    fs.writeFileSync(join(dir, `${stranger}.json`), originalBytes, { mode: 0o600 })
    expect(code(() => mailbox.readReceipt(message.operationId, stranger))).toBe('MAILBOX_CORRUPT')
    // The correctly named file still reads and bytes are untouched.
    expect(mailbox.readReceipt(message.operationId, receipt.receiptId)).toEqual(receipt)
    expect(fs.readFileSync(join(dir, `${receipt.receiptId}.json`)).equals(originalBytes)).toBe(true)
    // Internal receiptId tampered while the file name stays correct: still fails.
    const tampered = buildImageReceipt({ ...receipt, receiptId: stranger })
    fs.writeFileSync(join(dir, `${receipt.receiptId}.json`), canonicalJson(tampered), { mode: 0o600 })
    expect(code(() => mailbox.readReceipt(message.operationId, receipt.receiptId))).toBe('MAILBOX_CORRUPT')
    // Restoring the original content brings the receipt back, unmodified log-wise.
    fs.writeFileSync(join(dir, `${receipt.receiptId}.json`), originalBytes, { mode: 0o600 })
    expect(mailbox.readReceipt(message.operationId, receipt.receiptId)).toEqual(receipt)
  })

  it('publishReceipt binds request and CLAIMED admission before any file is created', () => {
    const root = temporary(), mailbox = mailboxAt(root)
    const OP = OPERATION_ID
    const receiptFor = (op: string, id: string, workerRunId = 'run-one',
      extra: Record<string, unknown> = {}): ImageWorkerReceipt => {
      const msg = request(op)
      return buildImageReceipt({
        receiptId: id, requestId: msg.requestId, operationId: op, workerRunId,
        outcome: 'FAILED', submission: 'RESPONSE_RECEIVED', executionFinished: true,
        startedAt: '2026-12-04T00:00:01.000Z', endedAt: '2026-12-04T00:00:02.000Z', durationMs: 1000,
        enginePid: 4242, httpStatus: 500, engineExit: null,
        requestDigest: msg.requestDigest,
        executionConfigDigest: '4'.repeat(64), protocolDigest: msg.protocolDigest,
        response: { path: null, bodySha256: null, sizeBytes: null }, image: null, evidence: [],
        error: { code: 'HTTP_STATUS', message: 'no retry' },
        ...extra,
      } as Parameters<typeof buildImageReceipt>[0])
    }
    const receiptOf = (op: string) => join(root, 'receipts', op)
    const rejectedWithoutFile = (op: string, publish: () => unknown): string => {
      const result = code(publish)
      expect(result, `expected rejection for ${op}`).not.toBe('NO_THROW')
      expect(fs.existsSync(receiptOf(op)), `no receipt dir for ${op}`).toBe(false)
      return result
    }
    // 1. No Request at all: reject, and no receipt directory is created.
    expect(rejectedWithoutFile('44444444-4444-4444-8444-444444444444',
      () => mailbox.publishReceipt(receiptFor('44444444-4444-4444-8444-444444444444', '33333333-3333-4333-8333-333333333351'))))
      .toBe('MAILBOX_CONFLICT')
    // 2. Request exists, no Admission: reject without creating a file.
    mailbox.publishRequest(request('55555555-5555-4555-8555-555555555555'))
    expect(rejectedWithoutFile('55555555-5555-4555-8555-555555555555',
      () => mailbox.publishReceipt(receiptFor('55555555-5555-4555-8555-555555555555', '33333333-3333-4333-8333-333333333352'))))
      .toBe('MAILBOX_CONFLICT')
    // 3. Admission is CANCELLED_BEFORE_CLAIM: reject.
    mailbox.publishRequest(request('66666666-6666-4666-8666-666666666666'))
    mailbox.cancelAdmission('66666666-6666-4666-8666-666666666666', 'ab'.repeat(32), 'SUPERSEDED')
    expect(rejectedWithoutFile('66666666-6666-4666-8666-666666666666',
      () => mailbox.publishReceipt(receiptFor('66666666-6666-4666-8666-666666666666', '33333333-3333-4333-8333-333333333353'))))
      .toBe('MAILBOX_CONFLICT')
    // 4. Receipt workerRunId disagrees with the Request: reject.
    mailbox.publishRequest(request())
    mailbox.claimAdmission(OP, request(OP).requestDigest, 'run-one')
    expect(rejectedWithoutFile(OP,
      () => mailbox.publishReceipt(receiptFor(OP, '33333333-3333-4333-8333-333333333354', 'run-other'))))
      .toBe('MAILBOX_CONFLICT')
    // 5. Receipt workerRunId agrees with the Request but not the Admission: reject.
    mailbox.claimAdmission('77777777-7777-4777-8777-777777777777', request('77777777-7777-4777-8777-777777777777').requestDigest, 'run-two')
    mailbox.publishRequest(request('77777777-7777-4777-8777-777777777777'))
    expect(rejectedWithoutFile('77777777-7777-4777-8777-777777777777',
      () => mailbox.publishReceipt(receiptFor('77777777-7777-4777-8777-777777777777', '33333333-3333-4333-8333-333333333355', 'run-one'))))
      .toBe('MAILBOX_CONFLICT')
    // 6. Claimed image dimensions disagree with the Request: reject.
    const wrongSize = receiptFor(OP, '33333333-3333-4333-8333-333333333356', 'run-one', {
      outcome: 'SUCCEEDED', httpStatus: 200, image: {
        path: 'offline/x.png', mimeType: 'image/png', sha256: '5'.repeat(64),
        pixelSha256: '6'.repeat(64), sizeBytes: 10, width: 65, height: 64 },
    })
    expect(rejectedWithoutFile(OP, () => mailbox.publishReceipt(wrongSize))).toBe('MAILBOX_CONFLICT')
    // 7-9. Fully bound FAILED / SUCCEEDED / UNKNOWN_OUTCOME receipts publish.
    const failed = receiptFor(OP, '33333333-3333-4333-8333-333333333357')
    mailbox.publishReceipt(failed)
    expect(fs.existsSync(join(receiptOf(OP), `${failed.receiptId}.json`))).toBe(true)
    const succeeded = receiptFor(OP, '33333333-3333-4333-8333-333333333358', 'run-one', {
      outcome: 'SUCCEEDED', httpStatus: 200, image: {
        path: 'offline/x.png', mimeType: 'image/png', sha256: '5'.repeat(64),
        pixelSha256: '6'.repeat(64), sizeBytes: 10, width: 64, height: 64 },
    })
    mailbox.publishReceipt(succeeded)
    expect(mailbox.readReceipt(OP, succeeded.receiptId)!.outcome).toBe('SUCCEEDED')
    const unknown = receiptFor(OP, '33333333-3333-4333-8333-333333333359', 'run-one', {
      outcome: 'UNKNOWN_OUTCOME', submission: 'MAY_HAVE_BEEN_SENT', executionFinished: false,
      endedAt: null, durationMs: 5, httpStatus: null, image: null, error: { code: 'HTTP_INCOMPLETE', message: 'uncertain' },
    })
    mailbox.publishReceipt(unknown)
    expect(mailbox.readReceipt(OP, unknown.receiptId)!.outcome).toBe('UNKNOWN_OUTCOME')
    // 10. Re-publishing a legal receipt is idempotent with identical bytes.
    const before = fs.readFileSync(join(receiptOf(OP), `${failed.receiptId}.json`))
    mailbox.publishReceipt(failed)
    expect(fs.readFileSync(join(receiptOf(OP), `${failed.receiptId}.json`)).equals(before)).toBe(true)
    // 11. A different receipt under an existing receiptId never overwrites it.
    const altered = receiptFor(OP, failed.receiptId, 'run-one', {
      outcome: 'FAILED', error: { code: 'HTTP_STATUS', message: 'different message' },
    })
    expect(code(() => mailbox.publishReceipt(altered))).toBe('MAILBOX_CONFLICT')
    expect(fs.readFileSync(join(receiptOf(OP), `${failed.receiptId}.json`)).equals(before)).toBe(true)
  })

  it('publishReceipt rejects when the admission claimed a different request digest', () => {
    const root = temporary(), mailbox = mailboxAt(root)
    const op = '99999999-9999-4999-8999-999999999999'
    mailbox.publishRequest(request(op))
    // The admission claims the operation but with a DIFFERENT request digest.
    mailbox.claimAdmission(op, 'ab'.repeat(32), 'run-one')
    const receipt = buildImageReceipt({
      receiptId: '33333333-3333-4333-8333-333333333360', requestId: REQUEST_ID, operationId: op,
      workerRunId: 'run-one', outcome: 'FAILED', submission: 'RESPONSE_RECEIVED',
      executionFinished: true, startedAt: '2026-12-04T00:00:01.000Z',
      endedAt: '2026-12-04T00:00:02.000Z', durationMs: 1000, enginePid: 4242, httpStatus: 500,
      engineExit: null, requestDigest: request(op).requestDigest,
      executionConfigDigest: '4'.repeat(64), protocolDigest: request(op).protocolDigest,
      response: { path: null, bodySha256: null, sizeBytes: null }, image: null, evidence: [],
      error: { code: 'HTTP_STATUS', message: 'no retry' },
    })
    expect(code(() => mailbox.publishReceipt(receipt))).toBe('MAILBOX_CONFLICT')
    // No receipts directory was created for the rejected operation.
    expect(fs.existsSync(join(root, 'receipts', op))).toBe(false)
    // Three-way digest agreement on a fresh operation publishes normally.
    const ok = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    mailbox.publishRequest(request(ok))
    mailbox.claimAdmission(ok, request(ok).requestDigest, 'run-one')
    expect(() => mailbox.publishReceipt(buildImageReceipt({
      ...receipt, operationId: ok, receiptId: '33333333-3333-4333-8333-333333333361',
      protocolDigest: request(ok).protocolDigest }))).not.toThrow()
    expect(fs.existsSync(join(root, 'receipts', ok, '33333333-3333-4333-8333-333333333361.json'))).toBe(true)
  })

  it('readReceipt enforces admission requestDigest binding independently', () => {
    const root = temporary(), mailbox = mailboxAt(root)
    const manualReceipt = (op: string): ImageWorkerReceipt => buildImageReceipt({
      receiptId: '33333333-3333-4333-8333-333333333362', requestId: REQUEST_ID, operationId: op,
      workerRunId: 'run-one', outcome: 'FAILED', submission: 'RESPONSE_RECEIVED',
      executionFinished: true, startedAt: '2026-12-04T00:00:01.000Z',
      endedAt: '2026-12-04T00:00:02.000Z', durationMs: 1000, enginePid: 4242, httpStatus: 500,
      engineExit: null, requestDigest: request(op).requestDigest,
      executionConfigDigest: '4'.repeat(64), protocolDigest: request(op).protocolDigest,
      response: { path: null, bodySha256: null, sizeBytes: null }, image: null, evidence: [],
      error: { code: 'HTTP_STATUS', message: 'no retry' },
    })
    // Historical/external state: receipt matches the request, admission does not.
    const broken = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    mailbox.publishRequest(request(broken))
    mailbox.claimAdmission(broken, 'ab'.repeat(32), 'run-one') // wrong digest claimed
    const receipt = manualReceipt(broken)
    const dir = join(root, 'receipts', broken)
    fs.mkdirSync(dir, { mode: 0o700 })
    fs.writeFileSync(join(dir, `${receipt.receiptId}.json`), canonicalJson(receipt), { mode: 0o600 })
    const bytes = fs.readFileSync(join(dir, `${receipt.receiptId}.json`))
    expect(code(() => mailbox.readReceipt(broken, receipt.receiptId))).toBe('MAILBOX_CONFLICT')
    expect(fs.readFileSync(join(dir, `${receipt.receiptId}.json`)).equals(bytes)).toBe(true) // untouched
    // Same file with a matching admission digest reads fine (discriminator check).
    const healthy = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    mailbox.publishRequest(request(healthy))
    mailbox.claimAdmission(healthy, request(healthy).requestDigest, 'run-one')
    const healthyReceipt = manualReceipt(healthy)
    const healthyDir = join(root, 'receipts', healthy)
    fs.mkdirSync(healthyDir, { mode: 0o700 })
    fs.writeFileSync(join(healthyDir, `${healthyReceipt.receiptId}.json`), canonicalJson(healthyReceipt), { mode: 0o600 })
    expect(mailbox.readReceipt(healthy, healthyReceipt.receiptId)).toEqual(healthyReceipt)
  })
})

describe('real cross-process admission contention (forked Node processes)', () => {
  interface HarnessMessage {
    type: string; pid: number; identity?: string; initError?: string | null
    mode?: string; outcome?: { decision: string; workerRunId: string | null; reason: string | null; digest: string } | null; error?: string | null
  }
  function harness(root: string): string {
    const runtime = join(root, 'runtime')
    fs.mkdirSync(join(runtime, 'handoff'), { recursive: true, mode: 0o700 })
    fs.mkdirSync(join(runtime, 'assets'), { mode: 0o700 })
    fs.writeFileSync(join(runtime, 'package.json'), '{"type":"commonjs"}', { mode: 0o600, flag: 'wx' })
    const options = { compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 } }
    const fix = (out: string) => out
      .replace(/require\("\.\/contracts"\)/g, 'require("./contracts.js")')
      .replace(/require\("\.\/protocol"\)/g, 'require("./protocol.js")')
      .replace(/require\("\.\.\/assets\/png"\)/g, 'require("../assets/png.js")')
    for (const [name, file] of [
      ['contracts', 'handoff/contracts.js'], ['protocol', 'handoff/protocol.js'], ['mailbox', 'handoff/mailbox.js'],
    ] as const) {
      const source = fs.readFileSync(join(__dirname, '..', 'apps/server/src/image-worker', `${name}.ts`), 'utf8')
      fs.writeFileSync(join(runtime, file), fix(transpileModule(source, options).outputText), { mode: 0o600, flag: 'wx' })
    }
    const png = fs.readFileSync(join(__dirname, '..', 'apps/server/src/assets/png.ts'), 'utf8')
    fs.writeFileSync(join(runtime, 'assets/png.js'), transpileModule(png, options).outputText, { mode: 0o600, flag: 'wx' })
    const path = join(runtime, 'harness.cjs')
    fs.writeFileSync(path, `
const { Mailbox } = require('./handoff/mailbox.js');
const [root, mode, operationId, requestDigest, identity] = process.argv.slice(2);
const mailbox = new Mailbox(root);
let initError = null;
try { mailbox.initialize(); } catch (error) { initError = error.code || 'ERROR'; }
process.send({ type: 'ready', pid: process.pid, initError });
process.once('message', () => {
  let outcome = null, error = null;
  try {
    const decision = mode === 'claim'
      ? mailbox.claimAdmission(operationId, requestDigest, identity)
      : mailbox.cancelAdmission(operationId, requestDigest, identity);
    outcome = { decision: decision.decision, workerRunId: decision.workerRunId ?? null,
      reason: decision.reason ?? null, digest: decision.admissionDigest };
  } catch (caught) { error = caught.code || 'ERROR'; }
  process.send({ type: 'result', pid: process.pid, mode, identity, outcome, error }, () => process.disconnect());
});
`, { mode: 0o600, flag: 'wx' })
    return path
  }
  function start(path: string, root: string, mode: string, identity: string, digest = DIGEST) {
    const child = fork(path, [root, mode, OPERATION_ID, digest, identity], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: [],
    })
    children.push(child)
    let diagnostics = ''
    child.stderr?.on('data', bytes => { diagnostics += bytes.toString() })
    const waitFor = (type: string) => new Promise<HarnessMessage>((resolve, reject) => {
      const timeout = setTimeout(() => { cleanup(); child.kill(); reject(new Error(`Harness ${type} timeout: ${diagnostics}`)) }, 15000)
      const onError = (error: Error) => { cleanup(); reject(error) }
      const onExit = () => { cleanup(); reject(new Error(`Harness exited before ${type}: ${diagnostics}`)) }
      const onMessage = (message: HarnessMessage) => { if (message.type === type) { cleanup(); resolve(message) } }
      function cleanup() {
        clearTimeout(timeout); child.off('error', onError); child.off('exit', onExit); child.off('message', onMessage)
      }
      child.on('message', onMessage); child.on('error', onError); child.on('exit', onExit)
    })
    return { child, ready: waitFor('ready'), result: waitFor('result') }
  }
  const root_of = (mailbox: Mailbox): string => (mailbox as unknown as { root: string }).root
  void root_of

  it.each([
    ['claim', 'claim'], ['claim', 'cancel'], ['cancel', 'cancel'],
  ])('two independent processes (%s vs %s): exactly one decision, both read the same one', async (modeA, modeB) => {
    const root = temporary(), mailbox = mailboxAt(root), path = harness(root)
    const a = start(path, root, modeA, modeA === 'claim' ? 'run-process-a' : 'NO_REASON_A')
    const b = start(path, root, modeB, modeB === 'claim' ? 'run-process-b' : 'NO_REASON_B')
    const ready = await Promise.all([a.ready, b.ready])
    expect(ready.every(message => !message.initError)).toBe(true)
    expect(ready[0].pid).not.toBe(ready[1].pid) // genuinely distinct OS processes
    a.child.send('go'); b.child.send('go')
    const results = await Promise.all([a.result, b.result])
    // No process errored; both read a final decision.
    expect(results.every(message => message.error === null && message.outcome !== null)).toBe(true)
    // The author is the process whose own identity appears in the final decision.
    const authored = results.filter(message => message.mode === 'claim'
      ? message.outcome!.workerRunId === message.identity
      : message.outcome!.reason === message.identity)
    expect(authored).toHaveLength(1) // exactly one publisher
    // Both saw the identical, self-verifying decision.
    expect(results[0].outcome!.digest).toBe(results[1].outcome!.digest)
    const decisionDir = join(root, 'admissions', OPERATION_ID)
    expect(fs.readdirSync(decisionDir)).toEqual(['decision.json'])
    const final = mailbox.readAdmission(OPERATION_ID)!
    expect(final.admissionDigest).toBe(results[0].outcome!.digest)
    expect(final.decision).toBe(authored[0].outcome!.decision)
    if (final.decision === 'CLAIMED') {
      expect(final.workerRunId).toBe(authored[0].identity) // the author's own identity
    } else {
      expect(final.reason).toMatch(/^NO_REASON_[AB]$/)
    }
  }, 30000)

  it('a decision published by one process is immutable against a second process claiming', async () => {
    const root = temporary(), mailbox = mailboxAt(root), path = harness(root)
    mailbox.claimAdmission(OPERATION_ID, DIGEST, 'run-parent')
    const bytes = () => fs.readFileSync(join(root, 'admissions', OPERATION_ID, 'decision.json'))
    const before = bytes()
    const child = start(path, root, 'claim', 'run-process-a')
    await child.ready
    child.child.send('go')
    const result = await child.result
    expect(result.error).toBeNull()
    expect(result.outcome!.decision).toBe('CLAIMED')
    expect(result.outcome!.workerRunId).toBe('run-parent') // read, never rewritten
    expect(bytes().equals(before)).toBe(true)
  }, 30000)

  it('competing processes with different request digests: one publishes, the other conflicts, no reuse', async () => {
    const root = temporary(), mailbox = mailboxAt(root), path = harness(root)
    const a = start(path, root, 'claim', 'run-process-a', DIGEST)
    const b = start(path, root, 'cancel', 'NO_REASON_B', 'cd'.repeat(32))
    await Promise.all([a.ready, b.ready])
    a.child.send('go'); b.child.send('go')
    const results = await Promise.all([a.result, b.result])
    // Exactly one decision was published; the loser must NOT receive the
    // winner's decision as its own result — it conflicts on the digest.
    const published = results.filter(message => message.error === null)
    expect(published).toHaveLength(1)
    const loser = results.find(message => message !== published[0])!
    const winner = published[0]
    expect(loser.error).toBe('MAILBOX_CONFLICT')
    expect(winner.outcome).not.toBeNull()
    const final = mailbox.readAdmission(OPERATION_ID)!
    expect(final.decision).toBe(winner.outcome!.decision)
    expect(final.requestDigest).toBe(winner.mode === 'claim' ? DIGEST : 'cd'.repeat(32))
    expect(final.admissionDigest).toBe(winner.outcome!.digest)
  }, 30000)
})
