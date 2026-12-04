import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as http from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { fork } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { EvidenceStore } from '../apps/server/src/image-worker/storage'
import { executionConfigDigest, ImageRequestExecutor, requestDigest } from '../apps/server/src/image-worker/executor'
import { ImageResultValidator, IMAGE_RESPONSE_MAX_BYTES } from '../apps/server/src/image-worker/validator'
import type { RequestResult, WorkerConfig, WorkerReport } from '../apps/server/src/image-worker/contracts'
import { pngCrc32, validatePng } from '../apps/server/src/assets/png'

// Keep real filesystem IO, but expose configurable exports for fault injection.
vi.mock('node:fs', async importOriginal => ({ ...await importOriginal<typeof import('node:fs')>() }))

const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
function chunk(type: string, data: Buffer) {
  const bytes = Buffer.alloc(data.length + 12)
  bytes.writeUInt32BE(data.length)
  bytes.write(type, 4)
  data.copy(bytes, 8)
  bytes.writeUInt32BE(pngCrc32(bytes.subarray(4, -4)), bytes.length - 4)
  return bytes
}
function png(red = 10) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4)
  header[8] = 8; header[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, red, 20, 30, 255]))), chunk('IEND', Buffer.alloc(0)),
  ])
}
const good = () => Buffer.from(JSON.stringify({ images: [png().toString('base64')] }))
const roots: string[] = []
const servers: http.Server[] = []
const children: ChildProcess[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>(resolve => { child.once('exit', () => resolve()); child.kill() })
    }
  }
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})
function temporary() {
  // A private temporary directory under a trusted home, NOT the shared /tmp
  // namespace (nor macOS's symlinked /var namespace).
  const root = fs.mkdtempSync(join(homedir(), '.image-worker-test-'))
  fs.chmodSync(root, 0o700)
  roots.push(root)
  return root
}
function storeAt(root = temporary(), run = 'run-one') {
  const store = new EvidenceStore(root)
  store.initialize(); store.claimRun(run)
  return store
}
function config(port: number, evidenceRoot: string, timeout = 2000): WorkerConfig {
  return {
    schema: 'locmodel-image-worker/v1', evidenceRoot,
    engine: { executable: 'NEVER_EXECUTED', modelDirectories: [], diffusionModel: '', encoder: '',
      vae: '', checkpoint: '', host: '127.0.0.1', port, encoderBackend: 'cpu', vaeTiling: false },
    parameters: { width: 1, height: 1, steps: 1, cfg_scale: 1, seed: 123, batch_size: 1,
      sampler_name: 'euler', scheduler: 'normal' },
    timing: { healthTimeoutMs: 1, startupTimeoutMs: 1, healthPollMs: 1,
      requestTimeoutMs: timeout, cleanupTimeoutMs: 1, portPollMs: 1 },
    resources: { intervalMs: 1, sampleTimeoutMs: 1, maxGapMs: 1, maxConsecutiveErrors: 1,
      minimumFreeMiB: 0, minimumFreePercent: 0, maximumSwapMiB: 1,
      maximumWorkerRssMiB: 1, maximumEngineRssMiB: 1, stopOnPressure: [] },
    requests: [],
  }
}
const request = { operationId: 'unsafe/../../operation', prompt: 'private prompt', negativePrompt: 'negative' }
async function fake(handler: http.RequestListener) {
  const server = http.createServer(handler)
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as { port: number }).port
}
function initial(operationId = request.operationId): RequestResult {
  return { workerRunId: 'run-one', operationId, requestDigest: hash('request'), outcome: 'NOT_SUBMITTED',
    submission: 'NOT_SENT', enginePid: null, startedAt: new Date().toISOString(), endedAt: null,
    httpStatus: null, durationMs: 0, responsePath: null, responseSha256: null, image: null, error: null }
}
type ExecutionResult = RequestResult & { executionConfigDigest?: string }

// Each harness is a real, independent Node process. It loads only the transpiled
// storage (+ its contracts dependency) and builtin HTTP, never any engine code.
function harness(root: string): string {
  const runtime = join(root, 'runtime')
  fs.mkdirSync(runtime, { mode: 0o700 })
  fs.writeFileSync(join(runtime, 'package.json'), '{"type":"commonjs"}', { mode: 0o600, flag: 'wx' })
  for (const name of ['storage', 'contracts']) {
    const source = fs.readFileSync(join(__dirname, '..', 'apps/server/src/image-worker', `${name}.ts`), 'utf8')
    fs.writeFileSync(join(runtime, `${name}.js`), transpileModule(source, {
      compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 },
    }).outputText, { mode: 0o600, flag: 'wx' })
  }
  const path = join(runtime, 'harness.cjs')
  fs.writeFileSync(path, `
const { EvidenceStore } = require('./storage.js');
const http = require('node:http');
const [root, port, runId, mode, serialized] = process.argv.slice(2);
const result = { ...JSON.parse(serialized), workerRunId: runId };
const store = new EvidenceStore(root);
let preflightError = null, absent = false;
try {
  store.initialize(); store.claimRun(runId);
  if (mode !== 'reserve-only') absent = store.readOperation(result.operationId) === null;
  else absent = true;
} catch (error) { preflightError = error.code || 'ERROR'; }
process.send({ type: 'ready', pid: process.pid, absent, preflightError });
process.once('message', async () => {
  let claimed = false, posted = false, code = null;
  try {
    if (preflightError) throw { code: preflightError };
    if (absent) {
      store.reserveOperation(result.operationId, result.requestDigest, result);
      claimed = true;
      store.saveOperation({ ...result, outcome: 'UNKNOWN_OUTCOME', submission: 'MAY_HAVE_BEEN_SENT' });
      await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: Number(port),
          path: '/fake-image', method: 'POST', agent: false,
          headers: { 'Content-Length': '2', Connection: 'close' } }, res => {
          res.resume(); res.on('end', resolve); res.on('error', reject);
        });
        req.setTimeout(2000, () => req.destroy(new Error('timeout')));
        req.on('error', reject); req.end('{}'); posted = true;
      });
    }
  } catch (error) { code = error.code || 'ERROR'; }
  process.send({ type: 'result', pid: process.pid, claimed, posted, code }, () => process.disconnect());
});
`, { mode: 0o600, flag: 'wx' })
  return path
}
interface HarnessMessage {
  type: string; pid: number; absent?: boolean; preflightError?: string | null
  claimed?: boolean; posted?: boolean; code?: string | null
}
function startHarness(path: string, root: string, port: number, run: string, mode = 'read-first') {
  const child = fork(path, [root, String(port), run, mode, JSON.stringify(initial())], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: [],
  })
  children.push(child)
  let diagnostics = ''
  child.stderr?.on('data', bytes => { diagnostics += bytes.toString() })
  const waitFor = (type: string) => new Promise<HarnessMessage>((resolve, reject) => {
    const timeout = setTimeout(() => { cleanup(); child.kill(); reject(new Error(`Harness ${type} timeout: ${diagnostics}`)) }, 5000)
    const onError = (error: Error) => { cleanup(); reject(error) }
    const onExit = () => { cleanup(); reject(new Error(`Harness exited before ${type}: ${diagnostics}`)) }
    const onMessage = (message: HarnessMessage) => {
      if (message.type === type) { cleanup(); resolve(message) }
    }
    function cleanup() {
      clearTimeout(timeout); child.off('error', onError); child.off('exit', onExit); child.off('message', onMessage)
    }
    child.on('message', onMessage); child.on('error', onError); child.on('exit', onExit)
  })
  return { child, ready: waitFor('ready'), result: waitFor('result') }
}

describe('image worker private technical evidence', () => {
  it('constructor does no IO; initialize rejects relative/shared/symlink/nonprivate roots', () => {
    const spy = vi.spyOn(fs, 'lstatSync')
    const lazy = new EvidenceStore('/does/not/exist')
    expect(spy).not.toHaveBeenCalled()
    expect(() => lazy.runDirectory).toThrow()
    spy.mockRestore()
    expect(() => new EvidenceStore('relative').initialize()).toThrow()
    expect(() => new EvidenceStore('/tmp/image-worker-unsafe').initialize()).toThrow()
    const root = temporary()
    const link = join(root, 'link')
    fs.symlinkSync(root, link)
    expect(() => new EvidenceStore(join(link, 'child')).initialize()).toThrow()
    fs.mkdirSync(join(root, 'shared'), { mode: 0o777 }); fs.chmodSync(join(root, 'shared'), 0o777)
    expect(() => new EvidenceStore(join(root, 'shared', 'child')).initialize()).toThrow()
    fs.chmodSync(root, 0o750)
    expect(() => new EvidenceStore(root).initialize()).toThrow()
  })

  it('creates and fsyncs a missing private root and random exclusive runs', () => {
    const parent = temporary(), root = join(parent, 'new-root')
    const sync = vi.spyOn(fs, 'fsyncSync')
    const one = storeAt(root), two = storeAt(root, 'run-two')
    expect(sync).toHaveBeenCalled()
    expect(one.runDirectory).not.toBe(two.runDirectory)
    expect(fs.statSync(root).mode & 0o777).toBe(0o700)
    expect(() => one.claimRun('again')).toThrow()
  })

  it('claims hashed operation across runs; refuses duplicate, unreadable or corrupt snapshots', () => {
    const root = temporary(), one = storeAt(root), two = storeAt(root, 'run-two'), result = initial()
    one.reserveOperation(result.operationId, result.requestDigest, result)
    expect(fs.readdirSync(join(root, 'operations'))).toEqual([hash(result.operationId)])
    expect(two.readOperation(result.operationId)).toEqual(result)
    expect(() => two.reserveOperation(result.operationId, result.requestDigest,
      { ...result, workerRunId: 'run-two' })).toThrow()
    const snapshot = join(root, 'operations', hash(result.operationId), 'snapshot.json')
    fs.chmodSync(snapshot, 0o644)
    expect(() => two.readOperation(result.operationId)).toThrow()
    fs.chmodSync(snapshot, 0o600)
    fs.writeFileSync(snapshot, JSON.stringify({ ...result, durationMs: 999 }))
    expect(() => two.readOperation(result.operationId)).toThrow()
    fs.writeFileSync(snapshot, '{"operationId":')
    expect(() => two.readOperation(result.operationId)).toThrow()
    fs.unlinkSync(snapshot)
    expect(() => two.readOperation(result.operationId)).toThrow()
  })

  it('short writes are completed; evidence/report never overwrite and are private', () => {
    const store = storeAt()
    const original = fs.writeSync
    vi.spyOn(fs, 'writeSync').mockImplementation(((fd: number, bytes: Buffer, offset: number, length: number, position: number) =>
      original(fd, bytes, offset, Math.min(2, length), position)) as typeof fs.writeSync)
    const bytes = Buffer.from('long private evidence')
    const path = store.writeEvidence('evidence.bin', bytes)
    expect(fs.readFileSync(path)).toEqual(bytes)
    expect(fs.statSync(path).mode & 0o777).toBe(0o600)
    const report = { workerRunId: 'run-one' } as WorkerReport
    const reportPath = store.saveReport(report)
    expect(() => store.saveReport(report)).toThrow()
    expect(fs.readFileSync(reportPath, 'utf8')).toBe(JSON.stringify(report))
    expect(fs.readFileSync(path)).toEqual(bytes)
    expect(() => store.writeEvidence('new.bin', bytes)).toThrow(expect.objectContaining({ code: 'EVIDENCE_UNKNOWN' }))
  })

  it.each(['before', 'after'])('rename uncertainty (%s) freezes writes and retains immutable evidence', stage => {
    const store = storeAt(), result = initial()
    store.reserveOperation(result.operationId, result.requestDigest, result)
    const next: RequestResult = { ...result, outcome: 'UNKNOWN_OUTCOME', submission: 'MAY_HAVE_BEEN_SENT' }
    const original = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (stage === 'after') original(from, to)
      throw new Error('injected rename uncertainty')
    })
    expect(() => store.saveOperation(next)).toThrow(expect.objectContaining({ code: 'EVIDENCE_UNKNOWN' }))
    expect(store.readOperation(result.operationId)?.outcome).toBe(stage === 'after' ? 'UNKNOWN_OUTCOME' : 'NOT_SUBMITTED')
    expect(() => store.saveOperation(result)).toThrow()
    expect(() => store.reserveOperation('new-op', hash('request'), initial('new-op'))).toThrow()
    expect(() => store.writeEvidence('new.bin', Buffer.from('x'))).toThrow()
    const dir = join(roots.at(-1)!, 'operations', hash(result.operationId))
    expect(fs.readdirSync(dir).some(name => name.startsWith('history-'))).toBe(true)
    expect(JSON.parse(fs.readFileSync(join(dir, 'initial.json'), 'utf8'))).toEqual(result)
  })

  it('does not let stale memory overwrite a newer snapshot or a terminal outcome', () => {
    const root = temporary(), store = storeAt(root), result = initial()
    store.reserveOperation(result.operationId, result.requestDigest, result)
    const newer = { ...result, outcome: 'UNKNOWN_OUTCOME', submission: 'MAY_HAVE_BEEN_SENT' }
    const snapshot = join(root, 'operations', hash(result.operationId), 'snapshot.json')
    const newerBytes = Buffer.from(JSON.stringify(newer))
    fs.writeFileSync(join(root, 'operations', hash(result.operationId), `record-${hash(newerBytes)}.json`),
      newerBytes, { mode: 0o600, flag: 'wx' })
    fs.writeFileSync(snapshot, newerBytes)
    expect(() => store.saveOperation(result)).toThrow()
    expect(store.readOperation(result.operationId)).toEqual(newer)
  })

  it.each(['directory-fsync', 'snapshot-readback'])('post-rename %s failure freezes without rollback', stage => {
    const store = storeAt(), result = initial()
    store.reserveOperation(result.operationId, result.requestDigest, result)
    const next: RequestResult = { ...result, outcome: 'UNKNOWN_OUTCOME', submission: 'MAY_HAVE_BEEN_SENT' }
    let renamed = false
    const rename = fs.renameSync, sync = fs.fsyncSync, read = fs.readSync
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { rename(from, to); renamed = true })
    if (stage === 'directory-fsync') {
      vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
        if (renamed && fs.fstatSync(fd).isDirectory()) throw new Error('directory sync failure')
        sync(fd)
      })
    } else {
      vi.spyOn(fs, 'readSync').mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
        if (renamed) throw new Error('readback failure')
        return read(...args)
      }) as typeof fs.readSync)
    }
    expect(() => store.saveOperation(next)).toThrow(expect.objectContaining({ code: 'EVIDENCE_UNKNOWN' }))
    vi.restoreAllMocks()
    expect(store.readOperation(result.operationId)).toEqual(next)
    expect(() => store.saveOperation(result)).toThrow()
  })

  it('a terminal snapshot cannot be rewritten even by its owning store', () => {
    const store = storeAt(), result = initial()
    store.reserveOperation(result.operationId, result.requestDigest, result)
    const terminal = { ...result, endedAt: new Date().toISOString() }
    store.saveOperation(terminal)
    expect(() => store.saveOperation(result)).toThrow()
    expect(store.readOperation(result.operationId)).toEqual(terminal)
  })

  it.each(['changed', 'missing'])('save refuses %s execution digest without modifying history', mode => {
    const root = temporary(), store = storeAt(root)
    const result: ExecutionResult = { ...initial(), executionConfigDigest: hash('execution') }
    store.reserveOperation(result.operationId, result.requestDigest, result)
    const dir = join(root, 'operations', hash(result.operationId))
    const before = fs.readdirSync(dir)
    const next: ExecutionResult = { ...result }
    if (mode === 'changed') next.executionConfigDigest = hash('different')
    else delete next.executionConfigDigest
    expect(() => store.saveOperation(next)).toThrow()
    expect(store.readOperation(result.operationId)).toEqual(result)
    expect(fs.readdirSync(dir)).toEqual(before)
  })

  it.each(['short', 'A'.repeat(64), null, 42])('rejects malformed present execution digest %s', digest => {
    const store = storeAt()
    const result = { ...initial(), executionConfigDigest: digest } as unknown as RequestResult
    expect(() => store.reserveOperation(result.operationId, result.requestDigest, result)).toThrow()
    expect(store.readOperation(result.operationId)).toBeNull()
  })

  it('decode rejects malformed execution digest even with a matching immutable record', () => {
    const root = temporary(), store = storeAt(root), result = initial()
    store.reserveOperation(result.operationId, result.requestDigest, result)
    const dir = join(root, 'operations', hash(result.operationId))
    const bytes = Buffer.from(JSON.stringify({ ...result, executionConfigDigest: 'not-a-digest' }))
    fs.writeFileSync(join(dir, `record-${hash(bytes)}.json`), bytes, { flag: 'wx', mode: 0o600 })
    fs.writeFileSync(join(dir, 'snapshot.json'), bytes)
    expect(() => store.readOperation(result.operationId)).toThrow(expect.objectContaining({ code: 'EVIDENCE_INVALID' }))
  })
})

describe('independent process operation guard — offline storage + fake HTTP only', () => {
  it('barrier releases two processes with absent snapshots: exactly one claim and one POST', async () => {
    let posts = 0
    const port = await fake((_req, res) => { posts++; res.end('ok') })
    const root = temporary(), observer = storeAt(root), path = harness(root)
    const a = startHarness(path, root, port, 'process-a'), b = startHarness(path, root, port, 'process-b')
    const ready = await Promise.all([a.ready, b.ready])
    expect(ready[0].pid).not.toBe(ready[1].pid)
    expect(ready.every(message => message.absent && message.preflightError === null)).toBe(true)
    // Both independent processes saw absence BEFORE this parent-controlled barrier.
    a.child.send('go'); b.child.send('go')
    const results = await Promise.all([a.result, b.result])
    expect(results.filter(message => message.claimed)).toHaveLength(1)
    expect(results.filter(message => message.posted)).toHaveLength(1)
    expect(posts).toBe(1)
    expect(['OPERATION_ALREADY_EXISTS', 'EVIDENCE_INVALID']).toContain(results.find(message => !message.claimed)!.code)
    expect(observer.readOperation(request.operationId)?.outcome).toBe('UNKNOWN_OUTCOME')
    expect(fs.readdirSync(join(root, 'operations'))).toEqual([hash(request.operationId)])
  }, 10000)

  it.each(['read-first', 'reserve-only'])('existing claim without snapshot rejects two processes (%s), zero POST', async mode => {
    let posts = 0
    const port = await fake((_req, res) => { posts++; res.end('ok') })
    const root = temporary(), observer = storeAt(root), path = harness(root)
    const operation = join(root, 'operations', hash(request.operationId))
    fs.mkdirSync(operation, { mode: 0o700 })
    const fd = fs.openSync(join(root, 'operations'), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY)
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    const a = startHarness(path, root, port, 'process-a', mode), b = startHarness(path, root, port, 'process-b', mode)
    await Promise.all([a.ready, b.ready])
    a.child.send('go'); b.child.send('go')
    const results = await Promise.all([a.result, b.result])
    expect(results.every(message => !message.claimed && !message.posted && message.code === 'EVIDENCE_INVALID')).toBe(true)
    expect(posts).toBe(0)
    expect(fs.readdirSync(operation)).toEqual([])
    expect(() => observer.readOperation(request.operationId)).toThrow()
  }, 10000)
})

describe('image worker response and private file validation', () => {
  const validator = () => new ImageResultValidator(config(1, '').parameters)
  it('accepts canonical base64 and explicit png data URL; hashes bytes and decoded pixels', () => {
    const { bytes, info } = validator().validateResponse(200, good())
    expect(bytes).toEqual(png())
    expect(info.sha256).toBe(hash(png()))
    expect(info.pixelSha256).toBe(hash(Buffer.from([10, 20, 30, 255])))
    const data = Buffer.from(JSON.stringify({ images: [`data:image/png;base64,${png().toString('base64')}`] }))
    expect(validator().validateResponse(200, data).info).toEqual(info)
  })
  it.each([
    Buffer.from('{}'), Buffer.from('{"images":[]}'), Buffer.from('{"images":["x","y"]}'),
    Buffer.from('{"images":["!!!!"]}'), Buffer.from('{"images":["AAAA\\n"]}'),
    Buffer.from('{"images":["data:image/jpeg;base64,AAAA"]}'),
    Buffer.from('{"images":[1]}'), Buffer.from('null'), Buffer.from([0xff]),
    Buffer.from(JSON.stringify({ images: [Buffer.from('not png').toString('base64')] })),
  ])('rejects unreliable JSON/base64/PNG', body => {
    expect(() => validator().validateResponse(200, body)).toThrow()
  })
  it('rejects non-200, wrong dimensions, corrupt PNG and noncanonical padding', () => {
    expect(() => validator().validateResponse(500, good())).toThrow()
    const parameters = { ...config(1, '').parameters, width: 2 }
    expect(() => new ImageResultValidator(parameters).validateResponse(200, good())).toThrow()
    const corrupted = png(); corrupted[50] ^= 1
    expect(() => validator().validateResponse(200, Buffer.from(JSON.stringify({ images: [corrupted.toString('base64')] })))).toThrow()
    expect(() => validator().validateResponse(200, Buffer.from('{"images":["AB=="]}'))).toThrow()
  })
  it('bounded file read rejects symlinks/shared mode/hardlinks/hash and pixel mismatch', () => {
    const store = storeAt(), path = store.writeEvidence('image.png', png()), info = validatePng(png())
    expect(validator().validateFile(path, info)).toEqual({ ...info, path })
    expect(() => validator().validateFile(path, { ...info, sha256: '0'.repeat(64) })).toThrow()
    expect(() => validator().validateFile(path, { ...info, pixelSha256: '0'.repeat(64) })).toThrow()
    const link = join(store.runDirectory, 'link.png')
    fs.symlinkSync(path, link)
    expect(() => validator().validateFile(link, info)).toThrow()
    const directoryLink = join(store.runDirectory, 'directory-link')
    fs.symlinkSync(store.runDirectory, directoryLink)
    expect(() => validator().validateFile(join(directoryLink, 'image.png'), info)).toThrow()
    fs.chmodSync(path, 0o644)
    expect(() => validator().validateFile(path, info)).toThrow()
    fs.chmodSync(path, 0o600)
    fs.linkSync(path, join(store.runDirectory, 'hard.png'))
    expect(() => validator().validateFile(path, info)).toThrow()
  })
  it('rejects oversized and nonregular files before any FD data read', () => {
    const store = storeAt(), path = store.writeEvidence('large.png', Buffer.alloc(0))
    fs.truncateSync(path, 16 * 1024 * 1024 + 1)
    const read = vi.spyOn(fs, 'readSync')
    expect(() => validator().validateFile(path, validatePng(png()))).toThrow()
    expect(() => validator().validateFile(store.runDirectory, validatePng(png()))).toThrow()
    expect(read).not.toHaveBeenCalled()
  })
})

describe('offline loopback image request executor', () => {
  it('exports canonical wire and execution digests independent of object insertion order', () => {
    const settings = config(12345, '/unused')
    const reordered = {
      ...settings,
      engine: Object.fromEntries(Object.entries(settings.engine).reverse()),
      parameters: Object.fromEntries(Object.entries(settings.parameters).reverse()),
    } as WorkerConfig
    expect(executionConfigDigest(reordered)).toBe(executionConfigDigest(settings))
    expect(requestDigest(reordered, { negativePrompt: 'negative', prompt: 'private prompt', operationId: 'other-id' }))
      .toBe(requestDigest(settings, request))
    const expectedBody = JSON.stringify({
      prompt: request.prompt, negative_prompt: request.negativePrompt,
      width: 1, height: 1, steps: 1, cfg_scale: 1, seed: 123, batch_size: 1,
      sampler_name: 'euler', scheduler: 'normal',
    })
    expect(requestDigest(settings, request)).toBe(hash(expectedBody))
    expect(executionConfigDigest(settings)).toBe(hash(JSON.stringify({
      executable: 'NEVER_EXECUTED', modelDirectories: [], diffusionModel: '', encoder: '', vae: '', checkpoint: '',
      encoderBackend: 'cpu', vaeTiling: false, host: '127.0.0.1', port: 12345,
      protocol: 'http:', method: 'POST', endpoint: '/sdapi/v1/txt2img',
    })))
    const timingOnly = { ...settings, timing: { ...settings.timing, requestTimeoutMs: 9999 } }
    expect(executionConfigDigest(timingOnly)).toBe(executionConfigDigest(settings))
    expect(requestDigest(timingOnly, request)).toBe(requestDigest(settings, request))
  })

  it.each(['missing', 'hash', 'private-mode', 'symlink'])('existing successful image %s damage rejects without POST or history change', async damage => {
    let posts = 0
    const port = await fake((_req, res) => { posts++; res.end(good()) })
    const root = temporary(), store = storeAt(root), settings = config(port, root)
    const result = await new ImageRequestExecutor(settings, store, 'run-one', () => null).execute(request)
    const dir = join(root, 'operations', hash(request.operationId))
    const before = new Map(fs.readdirSync(dir).map(name => [name, fs.readFileSync(join(dir, name))]))
    const path = result.image!.path
    if (damage === 'missing') fs.unlinkSync(path)
    if (damage === 'hash') fs.writeFileSync(path, png(11)) // Valid same-sized PNG, different bytes AND pixels.
    if (damage === 'private-mode') fs.chmodSync(path, 0o644)
    if (damage === 'symlink') {
      const target = join(store.runDirectory, 'replacement.png')
      fs.writeFileSync(target, png(), { flag: 'wx', mode: 0o600 })
      fs.unlinkSync(path); fs.symlinkSync(target, path)
    }
    const next = new ImageRequestExecutor(settings, storeAt(root, 'run-two'), 'run-two', () => null)
    await expect(next.execute(request)).rejects.toMatchObject({ code: 'EVIDENCE_INVALID' })
    await expect(next.execute(request)).rejects.toMatchObject({ code: 'EVIDENCE_INVALID' })
    expect(posts).toBe(1)
    expect(store.readOperation(request.operationId)).toEqual(result)
    expect(new Map(fs.readdirSync(dir).map(name => [name, fs.readFileSync(join(dir, name))]))).toEqual(before)
  })

  it.each([
    'executable', 'modelDirectories', 'diffusionModel', 'encoder', 'vae', 'checkpoint',
    'encoderBackend', 'vaeTiling', 'host', 'port',
  ] as const)('single execution identity change %s conflicts without POST or changing history', async key => {
    let posts = 0
    const port = await fake((_req, res) => { posts++; res.end(good()) })
    const root = temporary(), store = storeAt(root), settings = config(port, root)
    const original = await new ImageRequestExecutor(settings, store, 'run-one', () => null).execute(request)
    const changedValue = key === 'modelDirectories' ? ['/offline/model-only'] : key === 'vaeTiling' ? true :
      key === 'port' ? (port === 65535 ? port - 1 : port + 1) : key === 'host' ? '127.0.0.2' : 'changed-only'
    // Runtime-invalid host/backend are also conflicts on an EXISTING operation,
    // and must never bypass its guard to attempt another endpoint.
    const changed = { ...settings, engine: { ...settings.engine, [key]: changedValue } } as WorkerConfig
    expect(requestDigest(changed, request)).toBe(requestDigest(settings, request))
    expect(executionConfigDigest(changed)).not.toBe(executionConfigDigest(settings))
    const next = new ImageRequestExecutor(changed, storeAt(root, 'run-two'), 'run-two', () => null)
    await expect(next.execute(request)).rejects.toMatchObject({ code: 'EXECUTION_CONFIG_CONFLICT' })
    expect(store.readOperation(request.operationId)).toEqual(original)
    expect(posts).toBe(1)
  })

  it('UNKNOWN legacy receipt missing execution digest is blocked without POST or history upgrade', async () => {
    let posts = 0
    const port = await fake((_req, res) => { posts++; res.end(good()) })
    const root = temporary(), store = storeAt(root), settings = config(port, root)
    const old = { ...initial(), requestDigest: requestDigest(settings, request) }
    store.reserveOperation(old.operationId, old.requestDigest, old)
    const unknown: RequestResult = { ...old, outcome: 'UNKNOWN_OUTCOME', submission: 'MAY_HAVE_BEEN_SENT' }
    store.saveOperation(unknown)
    const next = new ImageRequestExecutor(settings, storeAt(root, 'run-two'), 'run-two', () => null)
    await expect(next.execute(request)).rejects.toMatchObject({ code: 'EXECUTION_CONFIG_CONFLICT' })
    expect(store.readOperation(request.operationId)).toEqual(unknown)
    expect(posts).toBe(0)
  })

  it('persists UNKNOWN before POST; succeeds only after private image and response readback', async () => {
    const root = temporary(), store = storeAt(root)
    let posts = 0, sent = ''
    const port = await fake((req, res) => {
      posts++
      expect(store.readOperation(request.operationId)).toMatchObject({ outcome: 'UNKNOWN_OUTCOME', submission: 'MAY_HAVE_BEEN_SENT' })
      expect(req.url).toBe('/sdapi/v1/txt2img')
      expect(req.method).toBe('POST')
      expect(req.headers.authorization).toBeUndefined()
      expect(req.headers.cookie).toBeUndefined()
      req.on('data', data => { sent += data.toString() })
      req.on('end', () => res.end(good()))
    })
    const executor = new ImageRequestExecutor(config(port, root), store, 'run-one', () => 321)
    const result = await executor.execute(request)
    expect((result as ExecutionResult).executionConfigDigest).toBe(executionConfigDigest(config(port, root)))
    const initialPath = join(root, 'operations', hash(request.operationId), 'initial.json')
    expect(JSON.parse(fs.readFileSync(initialPath, 'utf8')).executionConfigDigest).toBe(executionConfigDigest(config(port, root)))
    expect(result).toMatchObject({ outcome: 'SUCCEEDED', submission: 'RESPONSE_RECEIVED', httpStatus: 200, enginePid: 321 })
    expect(result.requestDigest).toBe(hash(sent))
    expect(result.responseSha256).toBe(hash(good()))
    expect(fs.readFileSync(result.responsePath!)).toEqual(good())
    expect(result.image).toEqual({ ...validatePng(png()), path: result.image!.path })
    expect(fs.readFileSync(result.image!.path)).toEqual(png())
    expect(fs.statSync(result.image!.path).mode & 0o777).toBe(0o600)
    expect(store.readOperation(request.operationId)).toEqual(result)
    expect(await executor.execute(request)).toEqual({ ...result, existing: true })
    await expect(executor.execute({ ...request, prompt: 'changed' })).rejects.toMatchObject({ code: 'OPERATION_DIGEST_CONFLICT' })
    expect(posts).toBe(1)
  })

  it.each([400, 500, 302])('complete HTTP %i is FAILED with evidence, never retried or redirected', async status => {
    const root = temporary(), store = storeAt(root)
    let posts = 0
    const port = await fake((_req, res) => { posts++; res.writeHead(status, { Location: 'http://example.invalid' }); res.end('error') })
    const executor = new ImageRequestExecutor(config(port, root), store, 'run-one', () => null)
    const result = await executor.execute(request)
    expect(result).toMatchObject({ outcome: 'FAILED', httpStatus: status, submission: 'RESPONSE_RECEIVED' })
    expect(fs.readFileSync(result.responsePath!, 'utf8')).toBe('error')
    await executor.execute(request)
    expect(posts).toBe(1)
  })

  it.each(['disconnect', 'timeout', 'abort'])('%s preserves partial evidence and UNKNOWN across runs without resend', async mode => {
    const root = temporary(), store = storeAt(root), controller = new AbortController()
    let posts = 0
    const port = await fake((_req, res) => {
      posts++
      res.writeHead(200, { 'Content-Length': '1000' }); res.write('partial')
      setTimeout(() => {
        if (mode === 'disconnect') res.destroy()
        if (mode === 'abort') controller.abort()
      }, 20)
    })
    const settings = config(port, root, 120)
    const result = await new ImageRequestExecutor(settings, store, 'run-one', () => null).execute(request, controller.signal)
    expect(result).toMatchObject({ outcome: 'UNKNOWN_OUTCOME', submission: 'MAY_HAVE_BEEN_SENT', httpStatus: 200 })
    expect(fs.readFileSync(result.responsePath!, 'utf8')).toBe('partial')
    expect(result.responseSha256).toBe(hash('partial'))
    const next = new ImageRequestExecutor(settings, storeAt(root, 'run-two'), 'run-two', () => null)
    expect(await next.execute(request)).toEqual({ ...result, existing: true })
    expect(posts).toBe(1)
  })

  it('pre-aborted signal produces durable NOT_SUBMITTED and zero POST', async () => {
    let posts = 0
    const port = await fake((_req, res) => { posts++; res.end(good()) })
    const root = temporary(), store = storeAt(root), controller = new AbortController()
    controller.abort()
    const result = await new ImageRequestExecutor(config(port, root), store, 'run-one', () => null).execute(request, controller.signal)
    expect(result).toMatchObject({ outcome: 'NOT_SUBMITTED', submission: 'NOT_SENT' })
    expect(store.readOperation(request.operationId)).toEqual(result)
    expect(posts).toBe(0)
  })

  it('strict active=1 rejects concurrent calls even for same operation; later calls work', async () => {
    let respond!: () => void, received!: () => void
    const arrived = new Promise<void>(resolve => { received = resolve })
    const port = await fake((_req, res) => { respond = () => res.end(good()); received() })
    const root = temporary(), store = storeAt(root)
    const executor = new ImageRequestExecutor(config(port, root), store, 'run-one', () => null)
    const first = executor.execute(request)
    await arrived
    await expect(executor.execute(request)).rejects.toMatchObject({ code: 'REQUEST_ACTIVE' })
    await expect(executor.execute({ ...request, operationId: 'other' })).rejects.toMatchObject({ code: 'REQUEST_ACTIVE' })
    respond()
    expect((await first).outcome).toBe('SUCCEEDED')
    expect((await executor.execute(request)).existing).toBe(true)
  })

  it.each(['invalid-json', 'invalid-png', 'wrong-dimensions', 'oversized-length', 'partial-length'])('200 %s remains UNKNOWN', async mode => {
    const port = await fake((_req, res) => {
      if (mode === 'oversized-length') {
        res.writeHead(200, { 'Content-Length': String(IMAGE_RESPONSE_MAX_BYTES + 1) }); res.end(); return
      }
      if (mode === 'partial-length') {
        res.writeHead(200, { 'Content-Length': '1000' }); res.write('x')
        setTimeout(() => res.destroy(), 10); return
      }
      res.end(mode === 'invalid-json' ? '{}' : mode === 'invalid-png' ? '{"images":["AAAA"]}' : good())
    })
    const root = temporary(), settings = config(port, root)
    if (mode === 'wrong-dimensions') settings.parameters.width = 2
    const result = await new ImageRequestExecutor(settings, storeAt(root), 'run-one', () => null).execute(request)
    expect(result.outcome).toBe('UNKNOWN_OUTCOME')
    expect(result.image).toBeNull()
    expect(result.responsePath).not.toBeNull()
  })

  it('streamed overlimit is bounded and retains the received prefix', async () => {
    const port = await fake((_req, res) => { res.writeHead(200); res.end(Buffer.alloc(IMAGE_RESPONSE_MAX_BYTES + 1, 65)) })
    const root = temporary()
    const result = await new ImageRequestExecutor(config(port, root), storeAt(root), 'run-one', () => null).execute(request)
    expect(result.outcome).toBe('UNKNOWN_OUTCOME')
    expect(result.error?.code).toBe('HTTP_TOO_LARGE')
    expect(fs.statSync(result.responsePath!).size).toBe(IMAGE_RESPONSE_MAX_BYTES)
  })

  it('request archival failure retains claim and never constructs HTTP', async () => {
    let posts = 0
    const port = await fake((_req, res) => { posts++; res.end(good()) })
    const root = temporary(), store = storeAt(root)
    const original = fs.openSync
    vi.spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
      if (String(path).endsWith('-request.json')) throw new Error('injected disk error')
      return original(path, flags, mode)
    })
    await expect(new ImageRequestExecutor(config(port, root), store, 'run-one', () => null).execute(request))
      .rejects.toMatchObject({ code: 'EVIDENCE_UNKNOWN' })
    expect(posts).toBe(0)
    expect(store.readOperation(request.operationId)?.outcome).toBe('NOT_SUBMITTED')
    expect(() => store.writeEvidence('later.bin', Buffer.from('x'))).toThrow()
  })

  it('pre-send rename uncertainty retains claim and never POSTs', async () => {
    let posts = 0
    const port = await fake((_req, res) => { posts++; res.end(good()) })
    const root = temporary(), store = storeAt(root), original = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { original(from, to); throw new Error('after rename') })
    await expect(new ImageRequestExecutor(config(port, root), store, 'run-one', () => null).execute(request))
      .rejects.toMatchObject({ code: 'EVIDENCE_UNKNOWN' })
    expect(posts).toBe(0)
    expect(store.readOperation(request.operationId)?.outcome).toBe('UNKNOWN_OUTCOME')
    const next = new ImageRequestExecutor(config(port, root), storeAt(root, 'run-two'), 'run-two', () => null)
    expect((await next.execute(request)).existing).toBe(true)
    expect(posts).toBe(0)
  })

  it('response archival failure is not generation FAILED; keeps files and freezes writes', async () => {
    const port = await fake((_req, res) => res.end(good()))
    const root = temporary(), store = storeAt(root), original = fs.openSync
    vi.spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
      if (String(path).endsWith('-response.bin') && typeof flags === 'number' && (flags & fs.constants.O_CREAT)) {
        const fd = original(path, flags, mode)
        fs.writeSync(fd, Buffer.from('retained prefix')); fs.closeSync(fd)
        throw new Error('injected archival failure')
      }
      return original(path, flags, mode)
    })
    await expect(new ImageRequestExecutor(config(port, root), store, 'run-one', () => null).execute(request))
      .rejects.toMatchObject({ code: 'EVIDENCE_UNKNOWN' })
    expect(store.readOperation(request.operationId)?.outcome).toBe('UNKNOWN_OUTCOME')
    const file = fs.readdirSync(store.runDirectory).find(name => name.endsWith('-response.bin'))!
    expect(fs.readFileSync(join(store.runDirectory, file), 'utf8')).toBe('retained prefix')
    expect(() => store.writeEvidence('later.bin', Buffer.from('x'))).toThrow()
  })

  it('final rename uncertainty does not overwrite newer success; retains image/response for reconciliation', async () => {
    const port = await fake((_req, res) => res.end(good()))
    const root = temporary(), store = storeAt(root), original = fs.renameSync
    let renames = 0
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      original(from, to)
      if (++renames === 2) throw new Error('final rename uncertain')
    })
    await expect(new ImageRequestExecutor(config(port, root), store, 'run-one', () => null).execute(request))
      .rejects.toMatchObject({ code: 'EVIDENCE_UNKNOWN' })
    const saved = store.readOperation(request.operationId)!
    expect(saved.outcome).toBe('SUCCEEDED')
    expect(fs.readFileSync(saved.image!.path)).toEqual(png())
    expect(fs.readFileSync(saved.responsePath!)).toEqual(good())
    expect(() => store.saveOperation({ ...saved, outcome: 'UNKNOWN_OUTCOME' })).toThrow()
    expect(store.readOperation(request.operationId)).toEqual(saved)
  })
})
