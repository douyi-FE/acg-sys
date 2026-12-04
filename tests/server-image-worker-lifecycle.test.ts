import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as http from 'node:http'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import type { ChildProcess } from 'node:child_process'
import { deflateSync } from 'node:zlib'
import { validateConfig, validateRuntimePaths } from '../apps/server/src/image-worker/config'
import { WorkerLifecycle, type LifecycleDependencies } from '../apps/server/src/image-worker/lifecycle'
import { EvidenceStore } from '../apps/server/src/image-worker/storage'
import { ImageRequestExecutor, executionConfigDigest, requestDigest } from '../apps/server/src/image-worker/executor'
import { ResourceMonitor } from '../apps/server/src/image-worker/resources'
import { WorkerFault, type EngineExit, type ResourceSummary, type WorkerConfig, type WorkerError, type WorkerReport } from '../apps/server/src/image-worker/contracts'
import { PNG_MAX_PIXELS, pngCrc32 } from '../apps/server/src/assets/png'

// Defaults must never start an engine or execute lsof/resource commands in this
// suite. Independent harnesses use their own Node-only adapters, not these mocks.
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: vi.fn(() => { throw new Error('Default engine spawn forbidden') }),
  execFile: vi.fn(() => { throw new Error('Default OS resource command forbidden') }),
}))

const project = process.cwd()
const source = join(project, 'apps/server/src/image-worker')
const requireHere = createRequire(resolve(project, 'package.json'))
const tsxRegister = requireHere.resolve('tsx/cjs')
let root: string
const servers: http.Server[] = []
const children: ChildProcess[] = []

beforeEach(() => {
  // EvidenceStore deliberately rejects shared /tmp and symlinked /var.
  root = fs.mkdtempSync(join(homedir(), '.image-worker-lifecycle-offline-'))
  fs.chmodSync(root, 0o700)
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
      if (child.connected) child.send({ command: 'finish' })
      else child.kill('SIGTERM')
      await closed
    }
  }
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  fs.rmSync(root, { recursive: true, force: true })
})

function config(count = 3): WorkerConfig {
  return {
    schema: 'locmodel-image-worker/v1', evidenceRoot: join(root, 'evidence'),
    engine: {
      executable: join(root, 'never-executed'), modelDirectories: [join(root, 'placeholder-directory')],
      diffusionModel: join(root, 'placeholder-diffusion'), encoder: join(root, 'placeholder-encoder'),
      vae: join(root, 'placeholder-vae'), checkpoint: 'offline-checkpoint',
      host: '127.0.0.1', port: 45678, encoderBackend: 'cpu', vaeTiling: true,
    },
    parameters: { width: 1, height: 1, steps: 8, cfg_scale: 1, seed: 42, batch_size: 1, sampler_name: 'euler', scheduler: 'normal' },
    timing: { healthTimeoutMs: 100, startupTimeoutMs: 2000, healthPollMs: 10, requestTimeoutMs: 2000, cleanupTimeoutMs: 1000, portPollMs: 10 },
    resources: {
      intervalMs: 10, sampleTimeoutMs: 20, maxGapMs: 50, maxConsecutiveErrors: 2,
      minimumFreeMiB: 100, minimumFreePercent: 10, maximumSwapMiB: 100,
      maximumWorkerRssMiB: 100, maximumEngineRssMiB: 200, stopOnPressure: ['warning', 'critical'],
    },
    requests: Array.from({ length: count }, (_, i) => ({ operationId: `operation-${i}`, prompt: `offline prompt ${i}`, negativePrompt: '' })),
  }
}
function set(cfg: WorkerConfig, key: string, value: unknown) {
  const parts = key.split('.')
  let target = cfg as unknown as Record<string, unknown>
  for (const part of parts.slice(0, -1)) target = target[part] as Record<string, unknown>
  target[parts.at(-1)!] = value
}
function invalid(cfg: unknown) {
  expect(() => validateConfig(cfg)).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }))
}
function summary(): ResourceSummary {
  return { samples: 1, errors: 0, consecutiveErrors: 0, last: null, minimumFreeMiB: 500,
    maximumSwapMiB: 0, maximumWorkerRssMiB: 10, maximumEngineRssMiB: 20, stopReason: null }
}
function exit(extra: Partial<EngineExit> = {}): EngineExit {
  return { pid: 321, startedAt: new Date().toISOString(), exitedAt: new Date().toISOString(),
    code: 0, signal: 'SIGTERM', closed: true, signalAttempted: true, signalSent: true,
    portReleased: true, error: null, ...extra }
}
function fixture(cfg = config(), overrides: Partial<LifecycleDependencies> = {}) {
  const order: string[] = []
  let stopResource!: (reason: WorkerError) => void
  let unexpectedExit: (() => void) | undefined
  const unsubscribe = vi.fn(() => { unexpectedExit = undefined })
  const engine = {
    pid: 321 as number | null, alive: true, closed: false,
    onUnexpectedExit: vi.fn((listener: () => void) => { unexpectedExit = listener; return unsubscribe }),
    waitForClose: vi.fn(async () => {}),
    start: vi.fn(async (signal?: AbortSignal) => { void signal; order.push('engine.start') }),
    assertOwned: vi.fn(async () => { order.push('engine.assertOwned') }),
    stop: vi.fn(async () => { order.push('engine.stop'); engine.alive = false; engine.closed = true; return exit() }),
  }
  const resources = {
    allowed: true, summary: summary(),
    isAllowedFor: vi.fn((pid: number | null) => { void pid; return resources.allowed }),
    start: vi.fn((_pid: () => number | null, stop: (reason: WorkerError) => void) => {
      order.push('resources.start'); stopResource = stop
    }),
    sample: vi.fn(async (pid: number | null) => { void pid; order.push('resources.sample') }),
    stop: vi.fn(async () => { order.push('resources.stop') }),
  }
  const store = new EvidenceStore(cfg.evidenceRoot)
  const preflight = vi.fn(() => { order.push('preflight') })
  const worker = new WorkerLifecycle(cfg, { engine, resources, store, preflight, ...overrides })
  return { worker, engine, resources, store, preflight, order, unsubscribe,
    emitExit: () => { engine.alive = false; unexpectedExit?.() },
    stopResource: (reason: WorkerError) => stopResource(reason) }
}
async function fakeHttp(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler)
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as { port: number }).port
}
function chunk(type: string, data: Buffer) {
  const bytes = Buffer.alloc(data.length + 12)
  bytes.writeUInt32BE(data.length); bytes.write(type, 4); data.copy(bytes, 8)
  bytes.writeUInt32BE(pngCrc32(bytes.subarray(4, -4)), bytes.length - 4)
  return bytes
}
function goodResponse() {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, 10, 20, 30, 255]))), chunk('IEND', Buffer.alloc(0))])
  return JSON.stringify({ images: [png.toString('base64')] })
}
function savedReport(f: ReturnType<typeof fixture>, report: WorkerReport) {
  const path = join(f.store.runDirectory, 'report.json')
  expect(JSON.parse(fs.readFileSync(path, 'utf8'))).toEqual(report)
  expect(fs.statSync(path).mode & 0o777).toBe(0o600)
}

describe('strict syntax-only Worker config', () => {
  it.each(['', 'engine', 'parameters', 'timing', 'resources', 'requests.0'])('rejects unknown fields at %j', key => {
    const cfg = config()
    set(cfg, key ? `${key}.unknown` : 'unknown', true)
    invalid(cfg)
  })
  it.each(['engine.executable', 'engine.diffusionModel', 'engine.encoder', 'engine.vae', 'evidenceRoot', 'engine.modelDirectories.0'])(
    'rejects relative, root, noncanonical and control-character paths in %s', key => {
      for (const value of ['relative', '/', `${root}/a/../b`, `${root}//b`, `${root}/b/`, `${root}/bad\npath`, '']) {
        const cfg = config(); set(cfg, key, value); invalid(cfg)
      }
    },
  )
  it.each([1023, 65536, 1234.5, NaN, Infinity, '45678'])('rejects invalid port %j', port => {
    const cfg = config(); set(cfg, 'engine.port', port); invalid(cfg)
  })
  it.each([1024, 65535])('accepts port boundary %i without IO', port => {
    const cfg = config(); cfg.engine.port = port
    expect(validateConfig(cfg).engine.port).toBe(port)
    expect(fs.readdirSync(root)).toEqual([])
  })
  it.each([
    ['parameters.width', 0], ['parameters.height', 1025], ['parameters.steps', 151],
    ['parameters.steps', 1.5], ['parameters.cfg_scale', -1], ['parameters.cfg_scale', 31],
    ['parameters.cfg_scale', NaN], ['timing.healthTimeoutMs', 0], ['timing.requestTimeoutMs', Infinity],
    ['resources.minimumFreePercent', 101], ['resources.maximumEngineRssMiB', 0],
    ['resources.maxConsecutiveErrors', 11], ['resources.intervalMs', '10'],
  ])('rejects invalid numeric field %s=%j', (key, value) => {
    const cfg = config(); set(cfg, key as string, value); invalid(cfg)
  })
  it('enforces aggregate PNG pixel limit independently of per-axis limits', () => {
    const cfg = config(); cfg.parameters.width = 768; cfg.parameters.height = 1024
    expect(validateConfig(cfg).parameters.width * cfg.parameters.height).toBe(PNG_MAX_PIXELS)
    cfg.parameters.width++; invalid(cfg)
    cfg.parameters.width = 1024; cfg.parameters.height = 1024; invalid(cfg)
  })
  it.each([-1, 0, 0xffffffff])('accepts seed boundary %i', seed => {
    const cfg = config(); cfg.parameters.seed = seed
    expect(validateConfig(cfg).parameters.seed).toBe(seed)
  })
  it.each([-2, 0x100000000, 0.5, NaN, Number.MAX_SAFE_INTEGER + 1, '42'])('rejects invalid seed %j', seed => {
    const cfg = config(); set(cfg, 'parameters.seed', seed); invalid(cfg)
  })
  it.each([
    ['engine.host', '0.0.0.0'], ['engine.encoderBackend', 'gpu'], ['engine.vaeTiling', 1],
    ['parameters.batch_size', 2], ['parameters.sampler_name', 'custom'], ['parameters.scheduler', 'custom'],
    ['engine.modelDirectories', []], ['engine.modelDirectories', Array(17).fill('/placeholder')],
    ['requests', []], ['requests', Array(101).fill({ operationId: 'x', prompt: 'x' })],
    ['resources.stopOnPressure', ['normal']], ['resources.stopOnPressure', ['warning', 'warning']],
  ])('rejects unsupported policy %s', (key, value) => {
    const cfg = config(); set(cfg, key as string, value); invalid(cfg)
  })
  it('rejects duplicate operation IDs even with different prompts', () => {
    const cfg = config(); cfg.requests[1].operationId = cfg.requests[0].operationId; invalid(cfg)
  })
  it.each(['health', 'cleanup', 'gap'])('rejects inconsistent %s deadlines', mode => {
    const cfg = config()
    if (mode === 'health') cfg.timing.healthTimeoutMs = cfg.timing.startupTimeoutMs + 1
    if (mode === 'cleanup') cfg.timing.portPollMs = cfg.timing.cleanupTimeoutMs + 1
    if (mode === 'gap') cfg.resources.maxGapMs = cfg.resources.intervalMs + cfg.resources.sampleTimeoutMs - 1
    invalid(cfg)
  })
  it('rejects accessors without invoking them, symbols, hidden properties and foreign prototypes', () => {
    const getter = vi.fn(() => 'locmodel-image-worker/v1')
    const accessor = config(); Object.defineProperty(accessor, 'schema', { enumerable: true, get: getter })
    invalid(accessor); expect(getter).not.toHaveBeenCalled()
    const symbol = config(); Object.defineProperty(symbol, Symbol('hidden'), { value: true }); invalid(symbol)
    const hidden = config(); Object.defineProperty(hidden, 'hidden', { value: true }); invalid(hidden)
    invalid(Object.assign(Object.create(null), config()))
    invalid(null); invalid([]); invalid({ ...config(), schema: 'v2' })
  })
  it('returns deep independent copies in both mutation directions', () => {
    const input = config(), result = validateConfig(input), original = structuredClone(input)
    expect(result).toEqual(original)
    input.engine.modelDirectories.push('/another'); input.requests[0].prompt = 'changed'
    input.resources.stopOnPressure.pop(); input.parameters.seed = 100; input.timing.healthPollMs = 11
    expect(result).toEqual(original)
    result.engine.modelDirectories[0] = '/copy'; result.requests[1].prompt = 'copy'
    result.resources.stopOnPressure.length = 0
    expect(input.engine.modelDirectories[0]).toBe(original.engine.modelDirectories[0])
    expect(input.requests[1]).toEqual(original.requests[1])
    expect(input.resources.stopOnPressure).toEqual(['warning'])
  })
})

describe('runtime path preflight with inert private placeholders only', () => {
  function paths() {
    const cfg = config()
    fs.mkdirSync(cfg.engine.modelDirectories[0], { mode: 0o700 })
    for (const path of [cfg.engine.executable, cfg.engine.diffusionModel, cfg.engine.encoder, cfg.engine.vae]) {
      fs.writeFileSync(path, 'inert offline placeholder', { mode: path === cfg.engine.executable ? 0o700 : 0o600 })
    }
    return cfg
  }
  it('accepts safe placeholders without executing or creating evidence', () => {
    const cfg = paths()
    expect(() => validateRuntimePaths(cfg)).not.toThrow()
    expect(fs.existsSync(cfg.evidenceRoot)).toBe(false)
  })
  it.each(['missing', 'symlink', 'shared-file', 'shared-parent', 'directory-as-file', 'nonexecutable'])(
    'rejects unsafe runtime path: %s', mode => {
      const cfg = paths()
      if (mode === 'missing') cfg.engine.encoder = join(root, 'missing')
      if (mode === 'symlink') {
        const link = join(root, 'link'); fs.symlinkSync(cfg.engine.encoder, link); cfg.engine.encoder = link
      }
      if (mode === 'shared-file') fs.chmodSync(cfg.engine.encoder, 0o666)
      if (mode === 'shared-parent') fs.chmodSync(root, 0o777)
      if (mode === 'directory-as-file') cfg.engine.encoder = cfg.engine.modelDirectories[0]
      if (mode === 'nonexecutable') fs.chmodSync(cfg.engine.executable, 0o600)
      expect(() => validateRuntimePaths(cfg)).toThrow(expect.objectContaining({ code: 'CONFIG_PATH_INVALID' }))
    },
  )
})

describe('WorkerLifecycle real evidence and loopback fake HTTP', () => {
  it('construction is lazy, copies input, and never touches default engine/models', () => {
    const cfg = config(), worker = new WorkerLifecycle(cfg)
    cfg.requests[0].prompt = 'mutated'; cfg.engine.modelDirectories.push('/mutated')
    expect(worker.config.requests[0].prompt).toBe('offline prompt 0')
    expect(worker.config.engine.modelDirectories).toHaveLength(1)
    expect(fs.readdirSync(root)).toEqual([])
  })
  it('executes a multi-request queue strictly serially, verifies durable UNKNOWN before every POST, and saves complete evidence', async () => {
    const cfg = config(), seen: string[] = []
    let active = 0, maximumActive = 0
    cfg.engine.port = await fakeHttp((req, res) => {
      active++; maximumActive = Math.max(maximumActive, active)
      let body = ''
      req.on('data', data => { body += data })
      req.on('end', () => {
        const prompt = JSON.parse(body).prompt
        seen.push(prompt)
        const operation = cfg.requests.find(q => q.prompt === prompt)!
        expect(run.store.readOperation(operation.operationId)).toMatchObject({ outcome: 'UNKNOWN_OUTCOME', submission: 'MAY_HAVE_BEEN_SENT' })
        expect(req.method).toBe('POST'); expect(req.url).toBe('/sdapi/v1/txt2img')
        setImmediate(() => { active--; res.end(goodResponse()) })
      })
    })
    // Construct after assigning the endpoint: lifecycle intentionally copies cfg.
    const run = fixture(cfg)
    const report = await run.worker.run()
    expect(maximumActive).toBe(1); expect(seen).toEqual(cfg.requests.map(q => q.prompt))
    expect(report.complete).toBe(true); expect(report.stopReason).toBeNull()
    expect(report.results.map(r => r.outcome)).toEqual(['SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED'])
    expect(run.resources.sample.mock.calls).toEqual([[null], [321], [321], [321]])
    expect(run.resources.isAllowedFor.mock.calls).toEqual([[null], [321], [321], [321], [321], [321], [321]])
    expect(run.engine.assertOwned).toHaveBeenCalledTimes(3)
    expect(run.order.slice(0, 4)).toEqual(['preflight', 'resources.start', 'resources.sample', 'engine.start'])
    expect(run.order.slice(-2)).toEqual(['resources.stop', 'engine.stop'])
    for (const result of report.results) {
      expect(run.store.readOperation(result.operationId)).toEqual(result)
      expect(result.executionConfigDigest).toBe(executionConfigDigest(run.worker.config))
      expect(result.requestDigest).toBe(requestDigest(run.worker.config, cfg.requests.find(q => q.operationId === result.operationId)!))
      expect(fs.readFileSync(result.responsePath!, 'utf8')).toBe(goodResponse())
      expect(fs.statSync(result.image!.path).mode & 0o777).toBe(0o600)
    }
    savedReport(run, report)
    await expect(run.worker.run()).rejects.toMatchObject({ code: 'WORKER_RUN_ONCE' })
  })
  it('disconnect yields UNKNOWN, stops later requests, and never resends it in another run', async () => {
    const cfg = config(); let posts = 0
    cfg.engine.port = await fakeHttp((req, res) => {
      posts++; req.resume()
      res.writeHead(200, { 'Content-Length': '1000' }); res.write('partial evidence')
      setImmediate(() => res.destroy())
    })
    const first = fixture(cfg), report = await first.worker.run()
    expect(report.complete).toBe(false); expect(report.stopReason?.code).toBe('UNKNOWN_OUTCOME')
    expect(report.results.map(r => r.outcome)).toEqual(['UNKNOWN_OUTCOME', 'NOT_SUBMITTED', 'NOT_SUBMITTED'])
    expect(report.results.slice(1).every(r => r.submission === 'NOT_SENT')).toBe(true)
    expect(fs.readFileSync(report.results[0].responsePath!, 'utf8')).toBe('partial evidence')
    savedReport(first, report)
    const second = fixture(cfg), next = await second.worker.run()
    expect(next.results[0]).toEqual({ ...report.results[0], existing: true })
    expect(second.store.runDirectory).not.toBe(first.store.runDirectory)
    expect(posts).toBe(1); savedReport(second, next)
  })
  it('complete HTTP error stops finite queue, retains response and is not retried', async () => {
    const cfg = config(); let posts = 0
    cfg.engine.port = await fakeHttp((req, res) => { posts++; req.resume(); res.writeHead(503); res.end('offline error') })
    const f = fixture(cfg), report = await f.worker.run()
    expect(report.results.map(r => r.outcome)).toEqual(['FAILED', 'NOT_SUBMITTED', 'NOT_SUBMITTED'])
    expect(report.stopReason?.code).toBe('HTTP_STATUS')
    expect(fs.readFileSync(report.results[0].responsePath!, 'utf8')).toBe('offline error')
    await fixture(cfg).worker.run(); expect(posts).toBe(1); savedReport(f, report)
  })
  it.each(['RESOURCE_LIMIT', 'RESOURCE_MONITOR_ERROR'])('resource callback %s stops before engine start', async code => {
    const f = fixture()
    f.resources.sample.mockImplementation(async () => {
      f.resources.allowed = false; f.stopResource({ code, message: 'offline resource stop' })
    })
    const report = await f.worker.run()
    expect(report.stopReason?.code).toBe(code); expect(report.complete).toBe(false)
    expect(f.engine.start).not.toHaveBeenCalled(); expect(f.engine.assertOwned).not.toHaveBeenCalled()
    expect(report.results.every(r => r.outcome === 'NOT_SUBMITTED')).toBe(true)
    expect(f.resources.stop).toHaveBeenCalledOnce(); expect(f.engine.stop).toHaveBeenCalledOnce()
    savedReport(f, report)
  })
  it('denies unreliable initial resource sample without starting engine', async () => {
    const f = fixture(); f.resources.allowed = false
    const report = await f.worker.run()
    expect(report.stopReason?.code).toBe('RESOURCE_NOT_READY')
    expect(f.engine.start).not.toHaveBeenCalled(); savedReport(f, report)
  })
  it('resource gate between requests preserves first success and blocks subsequent POST', async () => {
    const cfg = config(); let posts = 0
    cfg.engine.port = await fakeHttp((req, res) => { posts++; req.resume(); res.end(goodResponse()) })
    const f = fixture(cfg)
    f.resources.sample.mockImplementationOnce(async () => {}).mockImplementationOnce(async () => {})
      .mockImplementation(async () => { f.resources.allowed = false })
    const report = await f.worker.run()
    expect(report.results.map(r => r.outcome)).toEqual(['SUCCEEDED', 'NOT_SUBMITTED', 'NOT_SUBMITTED'])
    expect(posts).toBe(1); expect(report.stopReason?.code).toBe('RESOURCE_NOT_READY'); savedReport(f, report)
  })
  it('early engine exit watcher aborts an active HTTP request and blocks later work', async () => {
    const cfg = config()
    let posts = 0
    cfg.engine.port = await fakeHttp((req, res) => {
      posts++; req.resume(); res.writeHead(200); res.write('partial')
      run.engine.alive = false
    })
    const run = fixture(cfg), report = await run.worker.run()
    expect(report.stopReason?.code).toBe('ENGINE_EARLY_EXIT')
    expect(report.results.map(r => r.outcome)).toEqual(['UNKNOWN_OUTCOME', 'NOT_SUBMITTED', 'NOT_SUBMITTED'])
    expect(posts).toBe(1); expect(run.engine.stop).toHaveBeenCalledOnce(); savedReport(run, report)
  })
  it.each(['closed', 'portReleased'])('cleanup %s=false cannot turn successful requests into complete', async key => {
    const exitProcess = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('Lifecycle must not force process exit on incomplete cleanup')
    })
    const cfg = config(1)
    cfg.engine.port = await fakeHttp((req, res) => { req.resume(); res.end(goodResponse()) })
    const f = fixture(cfg)
    f.engine.stop.mockResolvedValue(exit({ [key]: false }))
    const report = await f.worker.run()
    expect(report.results[0].outcome).toBe('SUCCEEDED'); expect(report.complete).toBe(false)
    expect(report.engineExit[key as 'closed' | 'portReleased']).toBe(false); savedReport(f, report)
    expect(exitProcess).not.toHaveBeenCalled()
  })
  it.each(['preflight', 'startup', 'ownership', 'resource-cleanup', 'engine-cleanup'])('retains sanitized %s exception evidence and cleans up', async stage => {
    const cfg = config(1)
    cfg.engine.port = await fakeHttp((req, res) => { req.resume(); res.end(goodResponse()) })
    const f = fixture(cfg), error = new Error('SECRET path /credential and private prompt')
    if (stage === 'preflight') f.preflight.mockImplementation(() => { throw error })
    if (stage === 'startup') f.engine.start.mockRejectedValue(error)
    if (stage === 'ownership') f.engine.assertOwned.mockRejectedValue(error)
    if (stage === 'resource-cleanup') f.resources.stop.mockRejectedValue(error)
    if (stage === 'engine-cleanup') f.engine.stop.mockRejectedValue(error)
    const report = await f.worker.run()
    expect(report.complete).toBe(false); expect(report.stopReason?.code).toBe('WORKER_ERROR')
    expect(JSON.stringify(report)).not.toContain('SECRET')
    expect(f.resources.stop).toHaveBeenCalledOnce(); expect(f.engine.stop).toHaveBeenCalledOnce()
    expect(report.results[0].outcome).toBe(stage.endsWith('cleanup') ? 'SUCCEEDED' : 'NOT_SUBMITTED')
    savedReport(f, report)
  })
  it('structured startup failure preserves its code and never asserts ownership', async () => {
    const f = fixture()
    f.engine.start.mockRejectedValue(new WorkerFault('ENGINE_SPAWN_ERROR', 'Offline startup failed'))
    const report = await f.worker.run()
    expect(report.stopReason?.code).toBe('ENGINE_SPAWN_ERROR')
    expect(f.engine.assertOwned).not.toHaveBeenCalled(); savedReport(f, report)
  })
  it.each(['SIGINT', 'SIGTERM'])('requestStop(%s) before run prevents preflight/start and preserves first reason', async signal => {
    const f = fixture()
    f.worker.requestStop({ code: signal, message: `Worker received ${signal}` })
    f.worker.requestStop({ code: 'SECOND_REASON', message: 'ignored' })
    const report = await f.worker.run()
    expect(report.stopReason?.code).toBe(signal); expect(report.complete).toBe(false)
    expect(f.preflight).not.toHaveBeenCalled(); expect(f.engine.start).not.toHaveBeenCalled()
    expect(report.results.every(r => r.outcome === 'NOT_SUBMITTED')).toBe(true); savedReport(f, report)
  })
  it('recovers persisted success after an executor throws following its final commit', async () => {
    const cfg = config(1)
    cfg.engine.port = await fakeHttp((req, res) => { req.resume(); res.end(goodResponse()) })
    const f = fixture(cfg, { executor: { execute: async (request, signal) => {
      await execute.execute(request, signal)
      throw new WorkerFault('EVIDENCE_UNKNOWN', 'Injected uncertain final return')
    } } })
    const execute = new ImageRequestExecutor(f.worker.config, f.store, f.worker.workerRunId, () => f.engine.pid)
    const report = await f.worker.run()
    expect(report.complete).toBe(false); expect(report.stopReason?.code).toBe('EVIDENCE_UNKNOWN')
    expect(report.results[0]).toMatchObject({ outcome: 'SUCCEEDED', existing: true })
    expect(report.results[0].executionConfigDigest).toBe(executionConfigDigest(f.worker.config))
    expect(f.store.readOperation(cfg.requests[0].operationId)?.outcome).toBe('SUCCEEDED'); savedReport(f, report)
  })
  it('final report failure marks incomplete without overwriting retained successful evidence', async () => {
    const cfg = config(1)
    cfg.engine.port = await fakeHttp((req, res) => { req.resume(); res.end(goodResponse()) })
    const f = fixture(cfg)
    vi.spyOn(f.store, 'saveReport').mockImplementation(() => { throw new Error('offline disk failure') })
    const report = await f.worker.run()
    expect(report.complete).toBe(false); expect(report.stopReason?.code).toBe('EVIDENCE_UNKNOWN')
    expect(f.store.readOperation(cfg.requests[0].operationId)).toEqual(report.results[0])
    expect(fs.existsSync(report.results[0].image!.path)).toBe(true)
  })
  it('PID-specific resource denial overrides allowed=true and makes zero POST', async () => {
    const cfg = config(); let posts = 0
    cfg.engine.port = await fakeHttp((req, res) => { posts++; req.resume(); res.end(goodResponse()) })
    const f = fixture(cfg)
    f.resources.isAllowedFor.mockImplementation(pid => pid === null)
    const report = await f.worker.run()
    expect(f.resources.allowed).toBe(true)
    expect(f.resources.isAllowedFor.mock.calls).toEqual([[null], [321]])
    expect(f.engine.start).toHaveBeenCalledOnce()
    expect(f.engine.assertOwned).not.toHaveBeenCalled()
    expect(posts).toBe(0); expect(report.complete).toBe(false)
    expect(report.stopReason?.code).toBe('RESOURCE_NOT_READY')
    expect(report.results.every(r => r.outcome === 'NOT_SUBMITTED')).toBe(true)
    savedReport(f, report)
  })
  it('single real monitor sample error during async assertOwned denies submission without stop callback or abort', async () => {
    const cfg = config(1); let posts = 0
    cfg.engine.port = await fakeHttp((req, res) => { posts++; req.resume(); res.end(goodResponse()) })
    // Freeze only scheduling/monotonic time, not filesystem or HTTP. This keeps
    // background ticks and freshness deadlines out of the specific health race.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
    const sampler = vi.fn(async (pid: number | null) => ({
      at: new Date().toISOString(), monoMs: performance.now(), freeMiB: 500, freePercent: 60,
      pressure: 'normal' as const, swapMiB: 0, workerRssMiB: 10, engineRssMiB: pid === null ? 0 : 20,
    }))
    sampler.mockImplementationOnce(async () => ({
      at: new Date().toISOString(), monoMs: performance.now(), freeMiB: 500, freePercent: 60,
      pressure: 'normal', swapMiB: 0, workerRssMiB: 10, engineRssMiB: 0,
    })).mockImplementationOnce(async () => ({
      at: new Date().toISOString(), monoMs: performance.now(), freeMiB: 500, freePercent: 60,
      pressure: 'normal', swapMiB: 0, workerRssMiB: 10, engineRssMiB: 20,
    })).mockRejectedValueOnce(new Error('Offline transient sampler failure'))
    const monitor = new ResourceMonitor(cfg.resources, sampler)
    const stopCallback = vi.fn()
    const start = monitor.start.bind(monitor)
    vi.spyOn(monitor, 'start').mockImplementation((pid, onStop) => start(pid, reason => {
      stopCallback(reason); onStop(reason)
    }))
    const execute = vi.spyOn(ImageRequestExecutor.prototype, 'execute')
    const f = fixture(cfg, { resources: monitor })
    let signal: AbortSignal | undefined
    f.engine.pid = null
    f.engine.start.mockImplementation(async abortSignal => { signal = abortSignal; f.engine.pid = 321 })
    f.engine.assertOwned.mockImplementation(async () => {
      expect(monitor.isAllowedFor(f.engine.pid)).toBe(true)
      expect(signal?.aborted).toBe(false)
      // Third collection runs during the awaited health check: initial null
      // and owned-PID samples succeeded, but this error is below stop threshold.
      await monitor.sample(f.engine.pid)
      expect(monitor.isAllowedFor(f.engine.pid)).toBe(false)
      expect(monitor.summary).toMatchObject({ samples: 2, errors: 1, consecutiveErrors: 1, stopReason: null })
      expect(monitor.summary.consecutiveErrors).toBeLessThan(cfg.resources.maxConsecutiveErrors)
      expect(stopCallback).not.toHaveBeenCalled()
      expect(signal?.aborted).toBe(false)
    })
    try {
      const report = await f.worker.run()
      expect(sampler.mock.calls).toEqual([[null], [321], [321]])
      expect(f.engine.assertOwned).toHaveBeenCalledOnce()
      expect(execute).not.toHaveBeenCalled(); expect(posts).toBe(0)
      expect(stopCallback).not.toHaveBeenCalled()
      expect(report.resources).toMatchObject({ samples: 2, errors: 1, consecutiveErrors: 1, stopReason: null })
      expect(report.complete).toBe(false); expect(report.stopReason?.code).toBe('RESOURCE_NOT_READY')
      expect(report.results[0]).toMatchObject({ outcome: 'NOT_SUBMITTED', submission: 'NOT_SENT', image: null })
      expect(f.store.readOperation(cfg.requests[0].operationId)).toBeNull()
      savedReport(f, report)
    } finally {
      await monitor.stop()
      vi.useRealTimers()
    }
  })
  it('unexpected exit event aborts synchronously without waiting for the polling watcher', async () => {
    const f = fixture(config(), { executor: { execute: async (_request, signal) => {
      expect(f.engine.onUnexpectedExit).toHaveBeenCalledOnce()
      f.emitExit()
      expect(signal?.aborted).toBe(true)
      throw new WorkerFault('REQUEST_ABORTED', 'Offline request aborted')
    } } })
    const report = await f.worker.run()
    expect(report.stopReason?.code).toBe('ENGINE_EARLY_EXIT')
    expect(report.complete).toBe(false)
    expect(f.unsubscribe).toHaveBeenCalledOnce()
    savedReport(f, report)
  })
  it.each(['event', 'guard'])('last successful response followed by %s exit before cleanup is never complete', async mode => {
    const cfg = config(1)
    cfg.engine.port = await fakeHttp((req, res) => { req.resume(); res.end(goodResponse()) })
    const f = fixture(cfg, { executor: { execute: async (request, signal) => {
      const result = await executor.execute(request, signal)
      // No timer or await between response persistence and exit: exercise the
      // exact final-response/precleanup window rather than polling.
      if (mode === 'event') {
        f.emitExit()
        expect(signal?.aborted).toBe(true)
      } else f.engine.alive = false
      return result
    } } })
    const executor = new ImageRequestExecutor(f.worker.config, f.store, f.worker.workerRunId, () => f.engine.pid)
    const report = await f.worker.run()
    expect(report.results[0].outcome).toBe('SUCCEEDED')
    expect(report.complete).toBe(false); expect(report.stopReason?.code).toBe('ENGINE_EARLY_EXIT')
    expect(f.unsubscribe).toHaveBeenCalledOnce()
    savedReport(f, report)
  })
  it.each(['missing-digest', 'wrong-engine-digest', 'wrong-request-digest', 'missing-image', 'corrupt-image'])(
    'fallback rejects persisted success with %s instead of trusting or resubmitting it', async mode => {
      const cfg = config(1); let posts = 0
      cfg.engine.port = await fakeHttp((req, res) => { posts++; req.resume(); res.end(goodResponse()) })
      const first = fixture(cfg), initialReport = await first.worker.run()
      const original = first.store.readOperation(cfg.requests[0].operationId)!
      const saved = structuredClone(original)
      if (mode === 'missing-digest') delete saved.executionConfigDigest
      if (mode === 'wrong-engine-digest') {
        const changed = structuredClone(cfg); changed.engine.checkpoint = 'another-engine'
        saved.executionConfigDigest = executionConfigDigest(changed)
      }
      if (mode === 'wrong-request-digest') saved.requestDigest = '0'.repeat(64)
      if (mode === 'missing-image') fs.unlinkSync(saved.image!.path)
      if (mode === 'corrupt-image') fs.writeFileSync(saved.image!.path, 'corrupt offline image')
      const next = fixture(cfg)
      // Inject a decoded legacy/conflicting record at the store read boundary;
      // real storage/report persistence and image validation remain active.
      vi.spyOn(next.store, 'readOperation').mockReturnValue(saved)
      next.worker.requestStop({ code: 'EVIDENCE_UNKNOWN', message: 'Offline uncertain operation' })
      const report = await next.worker.run()
      expect(report.complete).toBe(false)
      expect(report.results[0]).toMatchObject({ outcome: 'UNKNOWN_OUTCOME', submission: 'MAY_HAVE_BEEN_SENT', image: null })
      expect(report.results[0].existing).toBeUndefined()
      expect(report.results[0].executionConfigDigest).toBe(executionConfigDigest(next.worker.config))
      expect(posts).toBe(1)
      expect(initialReport.results[0].executionConfigDigest).toBe(executionConfigDigest(first.worker.config))
      savedReport(next, report)
    },
  )
})

// No tsc/build, no dist: tsx/cjs loads the CURRENT source in a fresh Node process.
// All generated fixtures live inside this test's private temporary directory.
async function nodeHarness(code: string, args: string[] = []) {
  const path = join(root, `harness-${children.length}.cjs`)
  fs.writeFileSync(path, code, { mode: 0o600 })
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  const child = actual.spawn(process.execPath, ['--require', tsxRegister, path, ...args], {
    cwd: root, env: { ...process.env, NODE_OPTIONS: '' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  children.push(child)
  let stdout = '', stderr = ''
  child.stdout!.on('data', data => { stdout += data })
  child.stderr!.on('data', data => { stderr += data })
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }))
  })
  const messages: unknown[] = []
  let receive: ((message: unknown) => void) | undefined
  child.on('message', message => {
    if (receive) { const resolve = receive; receive = undefined; resolve(message) }
    else messages.push(message)
  })
  const nextMessage = () => messages.length ? Promise.resolve(messages.shift()) : new Promise<unknown>((resolve, reject) => {
    receive = resolve
    child.once('close', () => reject(new Error('Harness closed before IPC handshake')))
  })
  return { child, done, nextMessage }
}
function configFile(value: unknown = config()) {
  const path = join(root, 'config.json')
  fs.writeFileSync(path, JSON.stringify(value), { mode: 0o600 })
  return path
}
const cliHarness = `
const { main } = require(${JSON.stringify(join(source, 'cli.ts'))});
main(process.argv.slice(2)).then(code => { process.exitCode = code; });
`

describe('independent Node CLI without model or stale build artifacts', () => {
  it('import is inert even when argv looks like an execution request', async () => {
    const path = configFile()
    const run = await nodeHarness(`
require(${JSON.stringify(join(source, 'cli.ts'))});
process.stdout.write('IMPORTED_ONLY\\n');
`, ['--config', path])
    expect(await run.done).toMatchObject({ code: 0, signal: null, stdout: 'IMPORTED_ONLY\n', stderr: '' })
    expect(fs.existsSync(join(root, 'evidence'))).toBe(false)
  })
  it('--validate-only is truly syntax-only with nonexistent executable/model paths', async () => {
    const run = await nodeHarness(cliHarness, ['--config', configFile(), '--validate-only'])
    const output = await run.done
    expect(output).toMatchObject({ code: 0, signal: null, stderr: '' })
    expect(JSON.parse(output.stdout)).toEqual({ schema: 'locmodel-image-worker/v1', valid: true, executed: false })
    expect(fs.existsSync(join(root, 'evidence'))).toBe(false)
  })
  it.each([[], ['--unknown'], ['--config'], ['--validate-only', '/invalid'], ['--config', '/invalid', '--unknown'],
    ['--config', '/invalid', '--validate-only', 'extra']].map(args => [args]))('rejects invalid CLI arguments %j in a fresh process', async args => {
    const output = await (await nodeHarness(cliHarness, args)).done
    expect(output.code).toBe(1); expect(output.signal).toBeNull()
    expect(JSON.parse(output.stdout).error.code).toBe('CLI_ARGUMENTS')
    expect(fs.existsSync(join(root, 'evidence'))).toBe(false)
  })
  it.each(['unknown-field', 'relative-path', 'bad-json', 'symlink', 'directory', 'oversized'])(
    'rejects %s configuration before any engine/evidence IO', async mode => {
      const cfg = config()
      if (mode === 'unknown-field') set(cfg, 'engine.extraArgs', ['--unsafe'])
      let path = configFile(cfg)
      if (mode === 'relative-path') path = 'config.json'
      if (mode === 'bad-json') fs.writeFileSync(path, '{invalid SECRET')
      if (mode === 'symlink') { const link = join(root, 'config-link'); fs.symlinkSync(path, link); path = link }
      if (mode === 'directory') path = root
      if (mode === 'oversized') fs.truncateSync(path, 1024 * 1024 + 1)
      const output = await (await nodeHarness(cliHarness, ['--config', path, '--validate-only'])).done
      expect(output.code).toBe(1); expect(output.signal).toBeNull()
      expect(JSON.parse(output.stdout).complete).toBe(false)
      expect(JSON.parse(output.stdout).error.code).toBe(mode === 'bad-json' ? 'WORKER_ERROR' : 'CONFIG_INVALID')
      expect(output.stdout).not.toContain('SECRET')
      expect(fs.existsSync(cfg.evidenceRoot)).toBe(false)
    },
  )

  it.each([
    ['SIGTERM', false], ['SIGINT', false], ['UNCAUGHT_EXCEPTION', false], ['UNHANDLED_REJECTION', false],
    ['SIGTERM', true], ['SIGINT', true],
  ] as const)(
    'CLI receives %s with noncooperative=%s Node fake child and retains cleanup evidence', async (reason, noncooperative) => {
      // The child speaks only fake loopback HTTP and IPC. No sd-server binary,
      // model files, Asset APIs or LaunchAgent commands are involved.
      const fakePath = join(root, 'fake-sd-server.cjs')
      fs.writeFileSync(fakePath, `
const http = require('node:http');
let termCount = 0;
function finish() {
  process.send({ event: 'finishing', termCount });
  server.closeAllConnections();
  server.close(() => process.disconnect());
}
const server = http.createServer((req, res) => {
  req.resume();
  if (req.url === '/sdapi/v1/options') {
    res.end(JSON.stringify({ sd_model_checkpoint: 'offline-checkpoint' }));
  } else {
    res.writeHead(200); res.write('offline partial response');
    process.send({ event: 'post' });
  }
});
server.listen(0, '127.0.0.1', () => process.send({ event: 'ready', port: server.address().port }));
process.on('SIGTERM', () => {
  termCount++;
  if (!${noncooperative}) finish();
});
process.on('message', msg => {
  if (msg.command === 'finish') finish();
  if (msg.command === 'status') process.send({ event: 'status', termCount });
});
`, { mode: 0o600 })
      const cfg = config(), path = configFile(cfg)
      const harness = `
const cp = require('node:child_process');
const http = require('node:http');
const originalRequest = http.request;
http.request = function(options, callback) {
  return originalRequest.call(this, options, response => {
    callback(response);
    // Observe bytes on the receiving side before asking the parent for a
    // signal. A POST/IPC event alone does not prove response bytes arrived.
    response.once('data', () => {
      process.stdout.write('READY_FOR_SIGNAL\\n');
      if (${JSON.stringify(reason)} === 'UNCAUGHT_EXCEPTION') process.emit('uncaughtException', new Error('SECRET'));
      if (${JSON.stringify(reason)} === 'UNHANDLED_REJECTION') process.emit('unhandledRejection', new Error('SECRET'), Promise.resolve());
    });
  });
};
const { EngineProcess } = require(${JSON.stringify(join(source, 'engine.ts'))});
const lifecycle = require(${JSON.stringify(join(source, 'lifecycle.ts'))});
const Original = lifecycle.WorkerLifecycle;
let fake, ready = false, closed = false, waiting = false, killCalls = 0, termCount = 0, mainEnded = false;
const signals = ['SIGINT','SIGTERM','uncaughtException','unhandledRejection'];
const before = signals.map(s => process.listenerCount(s));
process.on('message', msg => {
  if (fake?.connected && (msg.command === 'finish' || msg.command === 'status')) fake.send(msg);
});
// Override only deployment boundaries. Queue, executor, health HTTP, storage,
// EngineProcess supervision and CLI signal registration all remain real.
const FakeLifecycle = class extends Original {
  constructor(config) {
    const engine = new EngineProcess(config, {
      spawn: () => {
        fake = cp.spawn(process.execPath, [${JSON.stringify(fakePath)}], {
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { ...process.env, NODE_OPTIONS: '' }
        });
        fake.on('close', () => { closed = true; });
        const kill = fake.kill.bind(fake);
        fake.kill = signal => { killCalls++; return kill(signal); };
        fake.on('message', msg => {
          if (msg.event === 'ready') { config.engine.port = msg.port; ready = true; }
          if (msg.event === 'finishing') termCount = msg.termCount;
          if (msg.event === 'status') process.send({ event: 'status', termCount: msg.termCount,
            killCalls, mainEnded, closed, handlers: signals.map(s => process.listenerCount(s)) });
        });
        return fake;
      },
      listeners: async () => ready && !closed ? [fake.pid] : [],
    });
    const resources = {
      allowed: true, summary: ${JSON.stringify(summary())},
      isAllowedFor(pid) { return pid === null || pid === engine.pid; },
      start() {}, async sample() {}, async stop() {}
    };
    super(config, { engine, resources, preflight() {} });
    // The fake child's ephemeral port is shared by EngineProcess and executor
    // after startup, without allocating a fixed global port.
    const copiedConfig = this.config;
    const start = engine.start.bind(engine);
    engine.start = async signal => {
      await start(signal);
      // Only the executor needs the copied endpoint, and no POST can occur
      // until real EngineProcess startup/health verification has completed.
      copiedConfig.engine.port = config.engine.port;
    };
  }
  requestStop(reason) {
    super.requestStop(reason);
    if (waiting) process.send({ event: 'later-signal', reason: reason.code, killCalls,
      mainEnded, handlers: signals.map(s => process.listenerCount(s)) });
  }
  async waitForEngineClose() {
    waiting = true;
    process.send({ event: 'waiting', killCalls, mainEnded, closed,
      handlers: signals.map(s => process.listenerCount(s)), before });
    await super.waitForEngineClose();
  }
};
// tsx exports are getter-only; replace this process's module-cache export
// object rather than assigning to an immutable named-export getter.
require.cache[require.resolve(${JSON.stringify(join(source, 'lifecycle.ts'))})].exports = {
  ...lifecycle, WorkerLifecycle: FakeLifecycle
};
const { main } = require(${JSON.stringify(join(source, 'cli.ts'))});
main(['--config', ${JSON.stringify(path)}]).then(code => {
  mainEnded = true;
  const after = signals.map(s => process.listenerCount(s));
  process.stdout.write(JSON.stringify({ harness: true, fakePid: fake?.pid, closed, killCalls, termCount,
    handlersRestored: JSON.stringify(before) === JSON.stringify(after) }) + '\\n');
  process.exitCode = code;
  process.disconnect();
});
`
      const run = await nodeHarness(harness)
      if (reason === 'SIGTERM' || reason === 'SIGINT') {
        // Synchronize on an actual POST, never a sleep or an assumed startup time.
        await new Promise<void>((resolve, reject) => {
          let received = ''
          const onData = (data: Buffer) => {
            received += data.toString()
            if (received.includes('READY_FOR_SIGNAL\n')) {
              run.child.stdout!.off('data', onData)
              expect(run.child.kill(reason)).toBe(true)
              resolve()
            }
          }
          run.child.stdout!.on('data', onData)
          run.child.once('close', () => reject(new Error('CLI exited before active request signal handshake')))
        })
      }
      if (noncooperative) {
        const waiting = await run.nextMessage() as { event: string; handlers: number[]; before: number[] }
        expect(waiting).toMatchObject({ event: 'waiting', killCalls: 1, mainEnded: false, closed: false })
        expect(waiting.handlers).toEqual(waiting.before.map(count => count + 1))
        // main has printed the incomplete report but is still awaiting real
        // close. Send both OS signals and require acknowledgements from the
        // still-installed CLI handlers, not a synthetic process.emit.
        for (const signal of ['SIGTERM', 'SIGINT'] as const) {
          expect(run.child.kill(signal)).toBe(true)
          const ack = await run.nextMessage()
          expect(ack).toMatchObject({ event: 'later-signal', reason: signal, killCalls: 1, mainEnded: false,
            handlers: waiting.handlers })
        }
        run.child.send({ command: 'status' })
        expect(await run.nextMessage()).toMatchObject({ event: 'status', termCount: 1, killCalls: 1,
          closed: false, mainEnded: false, handlers: waiting.handlers })
        expect(run.child.exitCode).toBeNull()
        // Only IPC grants the fake permission to exit normally; no SIGKILL
        // or repeated termination is used, including failure-path teardown.
        run.child.send({ command: 'finish' })
      }
      const output = await run.done
      expect(output.code).toBe(1); expect(output.signal).toBeNull(); expect(output.stderr).toBe('')
      const lines = output.stdout.trim().split('\n')
      expect(lines[0]).toBe('READY_FOR_SIGNAL')
      const report = JSON.parse(lines[1]) as WorkerReport
      const harnessResult = JSON.parse(lines[2])
      expect(harnessResult).toMatchObject({ harness: true, closed: true, handlersRestored: true, killCalls: 1, termCount: 1 })
      expect(report.complete).toBe(false); expect(report.stopReason?.code).toBe(reason)
      expect(report.results.map(r => r.outcome)).toEqual(['UNKNOWN_OUTCOME', 'NOT_SUBMITTED', 'NOT_SUBMITTED'])
      expect(report.engineExit).toMatchObject({ pid: harnessResult.fakePid, closed: !noncooperative,
        signalAttempted: true, signalSent: true, portReleased: !noncooperative })
      if (noncooperative) expect(report.engineExit.error?.code).toBe('ENGINE_CLEANUP_TIMEOUT')
      expect(output.stdout).not.toContain('SECRET')
      expect(fs.readFileSync(report.results[0].responsePath!, 'utf8')).toBe('offline partial response')
      const runs = fs.readdirSync(join(cfg.evidenceRoot, 'runs'))
      expect(runs).toHaveLength(1)
      expect(JSON.parse(fs.readFileSync(join(cfg.evidenceRoot, 'runs', runs[0], 'report.json'), 'utf8'))).toEqual(report)
      expect(() => process.kill(harnessResult.fakePid, 0)).toThrow()
    },
  )
})
