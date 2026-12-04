import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess, spawn } from 'node:child_process'
import { EngineProcess, buildEngineArgs, listeners, type EngineAdapters } from '../apps/server/src/image-worker/engine'
import { ResourceMonitor, macResourceSample } from '../apps/server/src/image-worker/resources'
import type { ResourceSample, WorkerConfig } from '../apps/server/src/image-worker/contracts'

const commands = vi.hoisted(() => ({ exec: vi.fn() }))
vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>()
  return { ...original, execFile: commands.exec, spawn: vi.fn(() => { throw new Error('Real spawn forbidden in offline tests') }) }
})

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'image-worker-engine-offline-'))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
  commands.exec.mockReset()
  commands.exec.mockImplementation(() => { throw new Error('Unconfigured command forbidden') })
})
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

function config(): WorkerConfig {
  return {
    schema: 'locmodel-image-worker/v1', evidenceRoot: root,
    engine: {
      executable: join(root, 'fake-engine'), modelDirectories: [join(root, 'model one'), join(root, 'model two')],
      diffusionModel: join(root, 'diffusion'), encoder: join(root, 'encoder'), vae: join(root, 'vae'),
      checkpoint: 'fake-checkpoint', host: '127.0.0.1', port: 45678, encoderBackend: 'cpu', vaeTiling: true,
    },
    parameters: { width: 768, height: 1024, steps: 8, cfg_scale: 1, seed: 42, batch_size: 1, sampler_name: 'euler', scheduler: 'normal' },
    timing: { healthTimeoutMs: 20, startupTimeoutMs: 100, healthPollMs: 5, requestTimeoutMs: 100, cleanupTimeoutMs: 50, portPollMs: 5 },
    resources: {
      intervalMs: 10, sampleTimeoutMs: 20, maxGapMs: 50, maxConsecutiveErrors: 2,
      minimumFreeMiB: 100, minimumFreePercent: 10, maximumSwapMiB: 100,
      maximumWorkerRssMiB: 100, maximumEngineRssMiB: 200, stopOnPressure: ['warning', 'critical'],
    }, requests: [],
  }
}
function fixture() {
  const cfg = config()
  const child = Object.assign(new EventEmitter(), {
    pid: 222, stdout: { resume: vi.fn() }, stderr: { resume: vi.fn() },
    kill: vi.fn((signal: string) => {
      expect(signal).toBe('SIGTERM')
      closed = true
      child.emit('exit', 0, 'SIGTERM')
      child.emit('close', 0, 'SIGTERM')
      return true
    }),
  })
  let spawned = false
  let closed = false
  const spawnFake = vi.fn(() => { spawned = true; return child as unknown as ChildProcess })
  const listenerFake = vi.fn(async () => spawned && !closed ? [child.pid] : [])
  const healthFake = vi.fn(async () => ({ sd_model_checkpoint: cfg.engine.checkpoint }))
  const adapters: EngineAdapters = {
    spawn: spawnFake as unknown as typeof spawn, listeners: listenerFake, health: healthFake,
    now: () => performance.now(), sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  }
  return { cfg, child, spawnFake, listenerFake, healthFake, adapters, engine: new EngineProcess(cfg, adapters), close: () => { closed = true; child.emit('close', 0, null) } }
}
const never = <T>() => new Promise<T>(() => {})
const healthy = (extra: Partial<ResourceSample> = {}): ResourceSample => ({
  at: new Date().toISOString(), monoMs: performance.now(), freeMiB: 500, freePercent: 60,
  pressure: 'normal', swapMiB: 0, workerRssMiB: 10, engineRssMiB: 20, ...extra,
})

describe('EngineProcess offline lifecycle', () => {
  it('builds argv exclusively from config and toggles VAE tiling', () => {
    const cfg = config()
    expect(buildEngineArgs(cfg)).toEqual([
      '--model-dir', cfg.engine.modelDirectories[0], '--model-dir', cfg.engine.modelDirectories[1],
      '--diffusion-model', cfg.engine.diffusionModel, '--llm', cfg.engine.encoder, '--vae', cfg.engine.vae,
      '--backend', 'te=cpu', '--vae-tiling', '--listen-ip', '127.0.0.1', '--listen-port', '45678',
    ])
    cfg.engine.vaeTiling = false
    expect(buildEngineArgs(cfg)).not.toContain('--vae-tiling')
  })
  it('starts once, verifies before requests, drains pipes and stops with real close and empty port', async () => {
    const f = fixture()
    expect(f.engine.pid).toBeNull()
    expect(f.engine.alive).toBe(false)
    await f.engine.start()
    expect(f.spawnFake).toHaveBeenCalledExactlyOnceWith(f.cfg.engine.executable, buildEngineArgs(f.cfg), { shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
    expect(f.child.stdout.resume).toHaveBeenCalledOnce()
    expect(f.child.stderr.resume).toHaveBeenCalledOnce()
    await f.engine.assertOwned()
    expect(f.healthFake).toHaveBeenCalledTimes(2)
    const first = f.engine.stop()
    expect(f.engine.stop()).toBe(first)
    const result = await first
    expect(result).toMatchObject({ pid: 222, closed: true, signalAttempted: true, signalSent: true, portReleased: true, error: null })
    expect(f.child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM')
    expect(f.engine.alive).toBe(false)
    await expect(f.engine.start()).rejects.toMatchObject({ code: 'ENGINE_ALREADY_STARTED' })
    await expect(f.engine.assertOwned()).rejects.toMatchObject({ code: 'ENGINE_NOT_ALIVE' })
  })
  it('does not spawn or touch a preexisting listener', async () => {
    const f = fixture()
    f.listenerFake.mockResolvedValue([999])
    const rejected = expect(f.engine.start()).rejects.toMatchObject({ code: 'ENGINE_PORT_OCCUPIED' })
    await vi.advanceTimersByTimeAsync(100)
    await rejected
    expect(f.spawnFake).not.toHaveBeenCalled()
    expect(f.child.kill).not.toHaveBeenCalled()
    expect(await f.engine.stop()).toMatchObject({ pid: null, portReleased: false, error: { code: 'ENGINE_CLEANUP_TIMEOUT' } })
  })
  it('treats listener query failure as failure, not an empty port', async () => {
    const f = fixture()
    f.listenerFake.mockRejectedValue(new Error('sensitive path'))
    const rejected = expect(f.engine.start()).rejects.toMatchObject({ code: 'ENGINE_LISTENERS_ERROR' })
    await vi.advanceTimersByTimeAsync(60)
    await rejected
    expect(f.spawnFake).not.toHaveBeenCalled()
    expect((await f.engine.stop()).error?.message).not.toContain('sensitive')
  })
  it('bounds a never-resolving preflight without later spawning', async () => {
    const f = fixture()
    f.listenerFake.mockImplementation(() => never<number[]>())
    const rejected = expect(f.engine.start()).rejects.toMatchObject({ code: 'ENGINE_LISTENERS_TIMEOUT' })
    await vi.advanceTimersByTimeAsync(100)
    await rejected
    expect(f.spawnFake).not.toHaveBeenCalled()
  })
  it('handles synchronous spawn failure without touching any process', async () => {
    const f = fixture()
    f.spawnFake.mockImplementation(() => { throw new Error('fake spawn failure') })
    await expect(f.engine.start()).rejects.toMatchObject({ code: 'ENGINE_SPAWN_ERROR' })
    expect(f.child.kill).not.toHaveBeenCalled()
    expect(await f.engine.stop()).toMatchObject({ pid: null, closed: false, portReleased: true })
  })
  it('does not claim close for asynchronous spawn error without PID', async () => {
    const f = fixture()
    Object.assign(f.child, { pid: undefined })
    f.listenerFake.mockResolvedValue([])
    const rejected = expect(f.engine.start()).rejects.toMatchObject({ code: 'ENGINE_SPAWN_ERROR' })
    await vi.advanceTimersByTimeAsync(1)
    f.child.emit('error', new Error('fake ENOENT'))
    await vi.advanceTimersByTimeAsync(60)
    await rejected
    expect(await f.engine.stop()).toMatchObject({ closed: false, signalAttempted: false, error: { code: 'ENGINE_CLEANUP_TIMEOUT' } })
    expect(f.child.kill).not.toHaveBeenCalled()
  })
  it('rejects checkpoint mismatch with owned-child cleanup', async () => {
    const f = fixture()
    f.healthFake.mockResolvedValue({ sd_model_checkpoint: 'wrong' })
    await expect(f.engine.start()).rejects.toMatchObject({ code: 'ENGINE_CHECKPOINT_MISMATCH' })
    expect(f.child.kill).toHaveBeenCalledOnce()
  })
  it('checks ownership after health and never kills a foreign listener', async () => {
    const f = fixture()
    f.healthFake.mockImplementation(async () => {
      f.listenerFake.mockResolvedValue([999])
      return { sd_model_checkpoint: f.cfg.engine.checkpoint }
    })
    const rejected = expect(f.engine.start()).rejects.toMatchObject({ code: 'ENGINE_OWNERSHIP_LOST' })
    await vi.advanceTimersByTimeAsync(100)
    await rejected
    expect(f.child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM')
    expect((await f.engine.stop()).portReleased).toBe(false)
  })
  it('refuses assertOwned before making health call when ownership is lost', async () => {
    const f = fixture()
    await f.engine.start()
    f.listenerFake.mockResolvedValue([999])
    await expect(f.engine.assertOwned()).rejects.toMatchObject({ code: 'ENGINE_OWNERSHIP_LOST' })
    expect(f.healthFake).toHaveBeenCalledOnce()
    const stop = f.engine.stop()
    await vi.advanceTimersByTimeAsync(60)
    await stop
  })
  it('detects checkpoint changes on request-time ownership assertion', async () => {
    const f = fixture()
    await f.engine.start()
    f.healthFake.mockResolvedValue({ sd_model_checkpoint: 'changed' })
    await expect(f.engine.assertOwned()).rejects.toMatchObject({ code: 'ENGINE_CHECKPOINT_MISMATCH' })
    await f.engine.stop()
  })
  it('polls failed health until success without respawn', async () => {
    const f = fixture()
    f.healthFake.mockRejectedValueOnce(new Error('not ready'))
    const start = f.engine.start()
    await vi.advanceTimersByTimeAsync(6)
    await start
    expect(f.spawnFake).toHaveBeenCalledOnce()
    expect(f.healthFake).toHaveBeenCalledTimes(2)
    await f.engine.stop()
  })
  it('enforces total startup deadline even when health never settles', async () => {
    const f = fixture()
    f.healthFake.mockImplementation(() => never())
    const rejected = expect(f.engine.start()).rejects.toMatchObject({ code: 'ENGINE_STARTUP_TIMEOUT' })
    await vi.advanceTimersByTimeAsync(160)
    await rejected
    expect(f.child.kill).toHaveBeenCalledOnce()
  })
  it('total startup timeout caps a longer single health timeout', async () => {
    const f = fixture()
    f.cfg.timing.healthTimeoutMs = 500
    f.cfg.timing.startupTimeoutMs = 30
    f.healthFake.mockImplementation(() => never())
    const rejected = expect(f.engine.start()).rejects.toMatchObject({ code: 'ENGINE_STARTUP_TIMEOUT' })
    await vi.advanceTimersByTimeAsync(31)
    await rejected
    expect(f.child.kill).toHaveBeenCalledOnce()
  })
  it('enforces single health timeout during assertOwned', async () => {
    const f = fixture()
    await f.engine.start()
    f.healthFake.mockImplementation(() => never())
    const rejected = expect(f.engine.assertOwned()).rejects.toMatchObject({ code: 'ENGINE_HEALTH_TIMEOUT' })
    await vi.advanceTimersByTimeAsync(21)
    await rejected
    await f.engine.stop()
  })
  it('aborts before start with no spawn', async () => {
    const f = fixture()
    const signal = AbortSignal.abort()
    await expect(f.engine.start(signal)).rejects.toMatchObject({ code: 'ENGINE_ABORTED' })
    expect(f.spawnFake).not.toHaveBeenCalled()
    expect(f.child.kill).not.toHaveBeenCalled()
  })
  it('aborts startup health and sends only one signal', async () => {
    const f = fixture()
    const abort = new AbortController()
    f.healthFake.mockImplementation(() => never())
    const rejected = expect(f.engine.start(abort.signal)).rejects.toMatchObject({ code: 'ENGINE_ABORTED' })
    await vi.advanceTimersByTimeAsync(1)
    abort.abort()
    await rejected
    await f.engine.stop()
    expect(f.child.kill).toHaveBeenCalledOnce()
  })
  it('stop during preflight prevents a late spawn', async () => {
    const f = fixture()
    let resolve!: (pids: number[]) => void
    f.listenerFake.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    const rejected = expect(f.engine.start()).rejects.toMatchObject({ code: 'ENGINE_ABORTED' })
    await f.engine.stop()
    resolve([])
    await rejected
    expect(f.spawnFake).not.toHaveBeenCalled()
  })
  it('records early exit without sending a signal to the exited child', async () => {
    const f = fixture()
    f.healthFake.mockImplementation(async () => {
      f.child.emit('exit', 3, null)
      f.close()
      return { sd_model_checkpoint: f.cfg.engine.checkpoint }
    })
    await expect(f.engine.start()).rejects.toMatchObject({ code: 'ENGINE_EARLY_EXIT' })
    expect(f.child.kill).not.toHaveBeenCalled()
    expect(await f.engine.stop()).toMatchObject({ code: 0, closed: true, signalAttempted: false })
  })
  it('latches nonzero exit after final request/precleanup and notifies synchronously once', async () => {
    const f = fixture()
    await f.engine.start()
    await f.engine.assertOwned()
    const callback = vi.fn(() => {
      expect(f.engine.alive).toBe(false)
      expect(f.engine.closed).toBe(false)
    })
    f.engine.onUnexpectedExit(callback)
    // No timer advancement or polling between event and notification.
    f.child.emit('exit', 7, null)
    expect(callback).toHaveBeenCalledOnce()
    await expect(f.engine.assertOwned()).rejects.toMatchObject({ code: 'ENGINE_EARLY_EXIT' })
    f.listenerFake.mockResolvedValue([])
    f.child.emit('close', 7, null)
    expect(callback).toHaveBeenCalledOnce()
    expect(await f.engine.stop()).toMatchObject({
      code: 7, closed: true, portReleased: true, signalAttempted: false, error: { code: 'ENGINE_EARLY_EXIT' },
    })
    expect(f.child.kill).not.toHaveBeenCalled()
  })
  it.each([0, 4])('close without exit locks early exit for code %i and notifies immediately', async code => {
    const f = fixture()
    await f.engine.start()
    const callback = vi.fn()
    f.engine.onUnexpectedExit(callback)
    f.listenerFake.mockResolvedValue([])
    f.child.emit('close', code, null)
    expect(callback).toHaveBeenCalledOnce()
    expect(f.engine.closed).toBe(true)
    await f.engine.waitForClose()
    expect((await f.engine.stop()).error?.code).toBe('ENGINE_EARLY_EXIT')
  })
  it('supports unsubscribe, late subscribers and callback failures without losing notification', async () => {
    const f = fixture()
    await f.engine.start()
    const removed = vi.fn()
    const unsubscribe = f.engine.onUnexpectedExit(removed)
    unsubscribe()
    unsubscribe()
    f.engine.onUnexpectedExit(() => { throw new Error('consumer failure') })
    const owner = vi.fn()
    f.engine.onUnexpectedExit(owner)
    f.child.emit('exit', 2, null)
    expect(removed).not.toHaveBeenCalled()
    expect(owner).toHaveBeenCalledOnce()
    const late = vi.fn()
    f.engine.onUnexpectedExit(late)()
    expect(late).toHaveBeenCalledOnce()
    f.child.emit('error', new Error('late error must not overwrite latch'))
    f.close()
    expect(owner).toHaveBeenCalledOnce()
    expect((await f.engine.stop()).error?.code).toBe('ENGINE_EARLY_EXIT')
  })
  it('waitForClose resolves without child but does not resolve for child error or exit', async () => {
    const f = fixture()
    await f.engine.waitForClose()
    expect(f.engine.closed).toBe(false)
    await f.engine.start()
    const settled = vi.fn()
    const waiting = f.engine.waitForClose().then(settled)
    expect(f.engine.waitForClose()).toBe(f.engine.waitForClose())
    f.child.emit('error', new Error('fake child error'))
    await Promise.resolve()
    expect(settled).not.toHaveBeenCalled()
    expect(f.engine.closed).toBe(false)
    f.child.emit('exit', 8, null)
    await Promise.resolve()
    expect(settled).not.toHaveBeenCalled()
    expect(f.engine.closed).toBe(false)
    f.listenerFake.mockResolvedValue([])
    f.child.emit('close', 8, null)
    await waiting
    expect(settled).toHaveBeenCalledOnce()
    expect(f.engine.closed).toBe(true)
    await f.engine.waitForClose()
    await f.engine.stop()
  })
  it('normal stopping exit/close does not notify or latch an unexpected exit', async () => {
    const f = fixture()
    await f.engine.start()
    const callback = vi.fn()
    f.engine.onUnexpectedExit(callback)
    const close = f.engine.waitForClose()
    expect((await f.engine.stop()).error).toBeNull()
    await close
    expect(f.engine.closed).toBe(true)
    expect(callback).not.toHaveBeenCalled()
  })
  it('owner can begin cleanup synchronously from unexpected-exit callback without killing exited child', async () => {
    const f = fixture()
    await f.engine.start()
    let cleanup: ReturnType<EngineProcess['stop']> | undefined
    f.engine.onUnexpectedExit(() => { cleanup = f.engine.stop() })
    f.listenerFake.mockResolvedValue([])
    f.child.emit('exit', 9, null)
    expect(cleanup).toBeDefined()
    expect(f.child.kill).not.toHaveBeenCalled()
    f.child.emit('close', 9, null)
    expect(await cleanup).toMatchObject({ closed: true, code: 9, error: { code: 'ENGINE_EARLY_EXIT' } })
  })
  it('cleanup timeout does not release waitForClose until a real later close', async () => {
    const f = fixture()
    await f.engine.start()
    f.child.kill.mockReturnValue(false)
    const settled = vi.fn()
    const waiting = f.engine.waitForClose().then(settled)
    const stop = f.engine.stop()
    await vi.advanceTimersByTimeAsync(60)
    expect((await stop).error?.code).toBe('ENGINE_CLEANUP_TIMEOUT')
    expect(settled).not.toHaveBeenCalled()
    f.child.emit('error', new Error('still not closed'))
    f.child.emit('exit', 1, null)
    await Promise.resolve()
    expect(settled).not.toHaveBeenCalled()
    f.close()
    await waiting
    expect(settled).toHaveBeenCalledOnce()
  })
  it('waits for close, not merely exit or an empty port', async () => {
    const f = fixture()
    await f.engine.start()
    f.child.emit('exit', 0, null)
    f.listenerFake.mockResolvedValue([])
    const stop = f.engine.stop()
    await vi.advanceTimersByTimeAsync(60)
    expect(await stop).toMatchObject({ closed: false, portReleased: true, signalAttempted: false, error: { code: 'ENGINE_CLEANUP_TIMEOUT' } })
    expect(f.child.kill).not.toHaveBeenCalled()
  })
  it('requires empty port even after close', async () => {
    const f = fixture()
    await f.engine.start()
    f.close()
    f.listenerFake.mockResolvedValue([999])
    const stop = f.engine.stop()
    await vi.advanceTimersByTimeAsync(60)
    expect(await stop).toMatchObject({ closed: true, portReleased: false, error: { code: 'ENGINE_CLEANUP_TIMEOUT' } })
    expect(f.child.kill).not.toHaveBeenCalled()
  })
  it.each(['false', 'throw', 'error'] as const)('never retries a failed SIGTERM (%s), and error is not close', async mode => {
    const f = fixture()
    await f.engine.start()
    f.child.kill.mockImplementation(() => {
      if (mode === 'throw') throw new Error('fake kill failure')
      if (mode === 'error') f.child.emit('error', new Error('fake process error'))
      return mode === 'error'
    })
    const stop = f.engine.stop()
    await vi.advanceTimersByTimeAsync(60)
    expect(await stop).toMatchObject({ closed: false, signalAttempted: true, signalSent: false, error: { code: 'ENGINE_CLEANUP_TIMEOUT' } })
    expect(f.child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM')
    await f.engine.stop()
    expect(f.child.kill).toHaveBeenCalledOnce()
  })
  it('returns cleanup verification fault rather than claiming port release', async () => {
    const f = fixture()
    await f.engine.start()
    f.listenerFake.mockRejectedValue(new Error('query unavailable'))
    const stop = f.engine.stop()
    await vi.advanceTimersByTimeAsync(60)
    expect(await stop).toMatchObject({ portReleased: false, error: { code: 'ENGINE_CLEANUP_TIMEOUT' } })
  })
  it('recovers transient cleanup query failure without pretending it was empty', async () => {
    const f = fixture()
    await f.engine.start()
    f.listenerFake.mockRejectedValueOnce(new Error('temporary query failure'))
    const stop = f.engine.stop()
    await vi.advanceTimersByTimeAsync(6)
    expect(await stop).toMatchObject({ closed: true, portReleased: true, error: null })
    expect(f.child.kill).toHaveBeenCalledOnce()
  })
  it('does not mutate cleanup report after timeout from a late listener result', async () => {
    const f = fixture()
    await f.engine.start()
    let resolve!: (pids: number[]) => void
    f.listenerFake.mockImplementation(() => new Promise(done => { resolve = done }))
    const stop = f.engine.stop()
    await vi.advanceTimersByTimeAsync(60)
    const report = await stop
    expect(report.error?.code).toBe('ENGINE_CLEANUP_TIMEOUT')
    resolve([])
    await vi.advanceTimersByTimeAsync(1)
    expect(await f.engine.stop()).toEqual(report)
  })
})

describe('default lsof adapter (execFile mocked, no shell or subprocess)', () => {
  function reply(error: unknown, stdout = '', stderr = '') {
    commands.exec.mockImplementation((_binary, _args, _options, callback) => { callback(error, stdout, stderr) })
  }
  it('parameterizes port, deduplicates PIDs and uses bounded execFile', async () => {
    reply(null, '222\n333\n222\n')
    expect(await listeners('127.0.0.1', 45678)).toEqual([222, 333])
    expect(commands.exec).toHaveBeenCalledWith('/usr/sbin/lsof', ['-nP', '-iTCP:45678', '-sTCP:LISTEN', '-t'],
      expect.objectContaining({ shell: false, timeout: 3000, killSignal: 'SIGTERM', maxBuffer: 65536 }), expect.any(Function))
  })
  it('accepts only diagnostic-free exit 1 as no listeners', async () => {
    reply({ code: 1 })
    expect(await listeners('127.0.0.1', 45678)).toEqual([])
  })
  it.each([
    [{ code: 'ENOENT' }, '', ''], [{ code: 1 }, '', 'permission denied'],
    [{ code: 1, killed: true }, '', ''], [{ code: 1, signal: 'SIGTERM' }, '', ''],
    [null, 'not-a-pid', ''], [null, '0', ''], [null, '9007199254740992', ''],
  ])('rejects failed or invalid query %#', async (error, stdout, stderr) => {
    reply(error, stdout as string, stderr as string)
    await expect(listeners('127.0.0.1', 45678)).rejects.toMatchObject({ code: 'ENGINE_LISTENERS_ERROR' })
  })
  it('rejects invalid ports without execFile', async () => {
    await expect(listeners('127.0.0.1', -1)).rejects.toMatchObject({ code: 'ENGINE_LISTENERS_ERROR' })
    expect(commands.exec).not.toHaveBeenCalled()
  })
})

describe('ResourceMonitor fake offline sampling', () => {
  it('starts denied, summarizes successful samples and returns isolated contract-only copies', async () => {
    const sampler = vi.fn(async () => ({ ...healthy(), raw: 'sensitive' }))
    const monitor = new ResourceMonitor(config().resources, sampler)
    expect(monitor.allowed).toBe(false)
    await monitor.sample(222)
    expect(monitor.allowed).toBe(true)
    expect(monitor.summary).toMatchObject({ samples: 1, errors: 0, minimumFreeMiB: 500, maximumSwapMiB: 0, maximumEngineRssMiB: 20 })
    expect(monitor.summary.last).not.toHaveProperty('raw')
    monitor.summary.last!.freeMiB = 0
    expect(monitor.summary.last!.freeMiB).toBe(500)
    await monitor.stop()
    expect(monitor.allowed).toBe(false)
    await monitor.sample(222)
    expect(sampler).toHaveBeenCalledOnce()
  })
  it('coalesces concurrent calls and never overlaps sampler work', async () => {
    let resolve!: (sample: ResourceSample) => void
    const sampler = vi.fn(() => new Promise<ResourceSample>(done => { resolve = done }))
    const monitor = new ResourceMonitor(config().resources, sampler)
    const first = monitor.sample(222)
    expect(monitor.sample(222)).toBe(first)
    await vi.advanceTimersByTimeAsync(1)
    resolve(healthy())
    await first
    expect(sampler).toHaveBeenCalledOnce()
    await monitor.stop()
  })
  it('serially resamples owned PID after null sampling and enforces engine RSS limit', async () => {
    let release!: (sample: ResourceSample) => void
    const sampler = vi.fn((pid: number | null) => pid === null
      ? new Promise<ResourceSample>(resolve => { release = resolve })
      : Promise.resolve(healthy({ engineRssMiB: 201 })))
    const monitor = new ResourceMonitor(config().resources, sampler)
    const baseline = monitor.sample(null)
    const owned = monitor.sample(222)
    const sameOwned = monitor.sample(222)
    expect(owned).not.toBe(baseline)
    await Promise.resolve()
    expect(sampler).toHaveBeenCalledExactlyOnceWith(null)
    expect(monitor.isAllowedFor(222)).toBe(false)
    release(healthy({ engineRssMiB: 0 }))
    await Promise.all([baseline, owned, sameOwned])
    expect(sampler.mock.calls.map(([pid]) => pid)).toEqual([null, 222])
    expect(monitor.summary).toMatchObject({ samples: 2, maximumEngineRssMiB: 201, stopReason: { code: 'RESOURCE_LIMIT' } })
    expect(monitor.isAllowedFor(222)).toBe(false)
    await monitor.stop()
  })
  it('only allows the most recent successful matching PID and denies while collecting', async () => {
    const sampler = vi.fn(async () => healthy())
    const monitor = new ResourceMonitor(config().resources, sampler)
    await monitor.sample(null)
    expect(monitor.isAllowedFor(null)).toBe(true)
    expect(monitor.isAllowedFor(222)).toBe(false)
    const owned = monitor.sample(222)
    expect(monitor.allowed).toBe(false)
    expect(monitor.isAllowedFor(null)).toBe(false)
    await owned
    expect(monitor.isAllowedFor(222)).toBe(true)
    expect(monitor.isAllowedFor(null)).toBe(false)
    await monitor.sample(333)
    expect(monitor.isAllowedFor(222)).toBe(false)
    expect(monitor.isAllowedFor(333)).toBe(true)
    await monitor.stop()
    expect(monitor.isAllowedFor(333)).toBe(false)
  })
  it('failed different-PID collection does not relabel the last successful null sample', async () => {
    const sampler = vi.fn(async () => healthy({ engineRssMiB: 0 }))
    const monitor = new ResourceMonitor(config().resources, sampler)
    await monitor.sample(null)
    sampler.mockRejectedValueOnce(new Error('owned PID metrics unavailable'))
    await monitor.sample(222)
    expect(monitor.summary.samples).toBe(1)
    expect(monitor.isAllowedFor(222)).toBe(false)
    expect(monitor.isAllowedFor(null)).toBe(false)
    await monitor.sample(null)
    expect(monitor.isAllowedFor(null)).toBe(true)
    expect(monitor.isAllowedFor(222)).toBe(false)
    await monitor.stop()
  })
  it('different PID waiters remain serial with one sampler active at a time', async () => {
    const releases: ((sample: ResourceSample) => void)[] = []
    let busy = 0
    let peak = 0
    const sampler = vi.fn(() => {
      peak = Math.max(peak, ++busy)
      return new Promise<ResourceSample>(resolve => {
        releases.push(value => { busy--; resolve(value) })
      })
    })
    const monitor = new ResourceMonitor(config().resources, sampler)
    const baseline = monitor.sample(null)
    const firstPid = monitor.sample(222)
    const otherPid = monitor.sample(333)
    await Promise.resolve()
    releases[0](healthy({ engineRssMiB: 0 }))
    await baseline
    await Promise.resolve()
    releases[1](healthy())
    await firstPid
    await Promise.resolve()
    releases[2](healthy())
    await otherPid
    expect(peak).toBe(1)
    expect(sampler.mock.calls).toHaveLength(3)
    expect(monitor.isAllowedFor(333)).toBe(true)
    await monitor.stop()
  })
  it('timed-out null sampling cannot satisfy owned PID or publish a late result', async () => {
    let release!: (sample: ResourceSample) => void
    const sampler = vi.fn(() => new Promise<ResourceSample>(resolve => { release = resolve }))
    const monitor = new ResourceMonitor(config().resources, sampler)
    const baseline = monitor.sample(null)
    const owned = monitor.sample(222)
    await vi.advanceTimersByTimeAsync(21)
    await Promise.all([baseline, owned])
    expect(monitor.summary.stopReason?.code).toBe('RESOURCE_SAMPLE_TIMEOUT')
    expect(monitor.isAllowedFor(null)).toBe(false)
    expect(monitor.isAllowedFor(222)).toBe(false)
    expect(sampler).toHaveBeenCalledOnce()
    release(healthy({ engineRssMiB: 0 }))
    await Promise.resolve()
    expect(monitor.summary.samples).toBe(0)
    await monitor.stop()
  })
  it('stop suppresses a queued different-PID collection', async () => {
    let release!: (sample: ResourceSample) => void
    const sampler = vi.fn(() => new Promise<ResourceSample>(resolve => { release = resolve }))
    const monitor = new ResourceMonitor(config().resources, sampler)
    const baseline = monitor.sample(null)
    const owned = monitor.sample(222)
    await Promise.resolve()
    const stop = monitor.stop()
    release(healthy({ engineRssMiB: 0 }))
    await Promise.all([baseline, owned, stop])
    expect(sampler).toHaveBeenCalledOnce()
    expect(monitor.summary.samples).toBe(0)
    expect(monitor.isAllowedFor(222)).toBe(false)
  })
  it.each([
    { freeMiB: 99 }, { freePercent: 9 }, { swapMiB: 101 }, { workerRssMiB: 101 },
    { engineRssMiB: 201 }, { pressure: 'warning' }, { pressure: 'critical' },
  ] as Partial<ResourceSample>[])('latches configured threshold and calls onStop once: %j', async extra => {
    const onStop = vi.fn()
    const sampler = vi.fn(async () => healthy(extra))
    const monitor = new ResourceMonitor(config().resources, sampler)
    monitor.start(() => 222, onStop)
    await vi.advanceTimersByTimeAsync(1)
    expect(onStop).toHaveBeenCalledExactlyOnceWith({ code: 'RESOURCE_LIMIT', message: 'Configured resource safety threshold reached' })
    expect(monitor.allowed).toBe(false)
    await vi.advanceTimersByTimeAsync(100)
    expect(sampler).toHaveBeenCalledOnce()
    await monitor.stop()
  })
  it('permits exact numeric threshold boundaries and configured normal pressure', async () => {
    const cfg = config().resources
    const monitor = new ResourceMonitor(cfg, async () => healthy({
      freeMiB: cfg.minimumFreeMiB, freePercent: cfg.minimumFreePercent, swapMiB: cfg.maximumSwapMiB,
      workerRssMiB: cfg.maximumWorkerRssMiB, engineRssMiB: cfg.maximumEngineRssMiB,
    }))
    await monitor.sample(null)
    expect(monitor.allowed).toBe(true)
    await monitor.stop()
  })
  it('uses configured pressure policy and accumulates extrema across samples', async () => {
    const sampler = vi.fn(async () => healthy({ pressure: 'warning' }))
      .mockResolvedValueOnce(healthy({ freeMiB: 400, swapMiB: 40, workerRssMiB: 50, engineRssMiB: 150 }))
    const monitor = new ResourceMonitor({ ...config().resources, stopOnPressure: [] }, sampler)
    await monitor.sample(222)
    await monitor.sample(222)
    expect(monitor.allowed).toBe(true)
    expect(monitor.summary).toMatchObject({
      samples: 2, minimumFreeMiB: 400, maximumSwapMiB: 40,
      maximumWorkerRssMiB: 50, maximumEngineRssMiB: 150, last: { pressure: 'warning' },
    })
    await monitor.stop()
  })
  it('denies after transient error and recovers with a successful sample', async () => {
    const sampler = vi.fn(async () => healthy()).mockRejectedValueOnce(new Error('sensitive'))
    const monitor = new ResourceMonitor(config().resources, sampler)
    await monitor.sample(222)
    expect(monitor.allowed).toBe(false)
    expect(monitor.summary).toMatchObject({ errors: 1, consecutiveErrors: 1, stopReason: null })
    await monitor.sample(222)
    expect(monitor.allowed).toBe(true)
    expect(monitor.summary).toMatchObject({ errors: 1, consecutiveErrors: 0, samples: 1 })
    await monitor.stop()
  })
  it.each([() => Promise.reject(new Error('secret')), async () => healthy({ pressure: 'unknown' as ResourceSample['pressure'] }), async () => healthy({ freeMiB: NaN })])(
    'treats failed or unknown metrics as monitor errors %#', async sampler => {
      const monitor = new ResourceMonitor(config().resources, sampler)
      await monitor.sample(222)
      await monitor.sample(222)
      expect(monitor.summary).toMatchObject({ samples: 0, errors: 2, consecutiveErrors: 2, stopReason: { code: 'RESOURCE_MONITOR_ERROR' } })
      expect(JSON.stringify(monitor.summary)).not.toContain('secret')
      await monitor.stop()
    },
  )
  it('times out stuck sampling and does not overlap a late underlying operation', async () => {
    let resolve!: (sample: ResourceSample) => void
    const sampler = vi.fn(() => new Promise<ResourceSample>(done => { resolve = done }))
    const onStop = vi.fn()
    const monitor = new ResourceMonitor(config().resources, sampler)
    monitor.start(() => 222, onStop)
    await vi.advanceTimersByTimeAsync(25)
    expect(monitor.summary.stopReason?.code).toBe('RESOURCE_SAMPLE_TIMEOUT')
    await monitor.sample(222)
    expect(sampler).toHaveBeenCalledOnce()
    await monitor.stop()
    resolve(healthy())
    await vi.advanceTimersByTimeAsync(1)
    expect(monitor.summary.samples).toBe(0)
    expect(onStop).toHaveBeenCalledOnce()
  })
  it('stops on maximum sample gap even before consecutive-error limit', async () => {
    const cfg = { ...config().resources, maxConsecutiveErrors: 100 }
    const onStop = vi.fn()
    const monitor = new ResourceMonitor(cfg, async () => { throw new Error('unavailable') })
    monitor.start(() => 222, onStop)
    await vi.advanceTimersByTimeAsync(61)
    expect(monitor.summary.stopReason?.code).toBe('RESOURCE_SAMPLE_GAP')
    expect(onStop).toHaveBeenCalledOnce()
    await monitor.stop()
  })
  it('rejects a successful sample completing beyond maxGap', async () => {
    const cfg = { ...config().resources, sampleTimeoutMs: 100, maxGapMs: 15 }
    const monitor = new ResourceMonitor(cfg, () => new Promise(resolve => setTimeout(() => resolve(healthy()), 20)))
    const sample = monitor.sample(222)
    await vi.advanceTimersByTimeAsync(21)
    await sample
    expect(monitor.summary.stopReason?.code).toBe('RESOURCE_SAMPLE_GAP')
    await monitor.stop()
  })
  it('stop drains bounded in-flight work without publishing it, cannot restart', async () => {
    const sampler = vi.fn(() => new Promise<ResourceSample>(resolve => setTimeout(() => resolve(healthy()), 10)))
    const monitor = new ResourceMonitor(config().resources, sampler)
    monitor.start(() => 222, vi.fn())
    await vi.advanceTimersByTimeAsync(1)
    const stop = monitor.stop()
    await vi.advanceTimersByTimeAsync(20)
    await stop
    monitor.start(() => 222, vi.fn())
    await monitor.sample(222)
    expect(monitor.summary.samples).toBe(0)
    expect(sampler).toHaveBeenCalledOnce()
  })
  it('stop before sampler microtask prevents the queued collection from starting', async () => {
    const sampler = vi.fn(async () => healthy())
    const monitor = new ResourceMonitor(config().resources, sampler)
    const pending = monitor.sample(222)
    await monitor.stop()
    await pending
    expect(sampler).not.toHaveBeenCalled()
    expect(monitor.summary.samples).toBe(0)
  })
  it('consumer callback exceptions do not bypass the stop latch or become unhandled', async () => {
    const monitor = new ResourceMonitor(config().resources, async () => healthy({ pressure: 'critical' }))
    monitor.start(() => 222, () => { throw new Error('callback failure') })
    await vi.advanceTimersByTimeAsync(1)
    expect(monitor.summary.stopReason?.code).toBe('RESOURCE_LIMIT')
    await monitor.stop()
  })
  it('reports PID provider errors without unhandled timer exceptions', async () => {
    const onStop = vi.fn()
    const monitor = new ResourceMonitor(config().resources, async () => healthy())
    monitor.start(() => { throw new Error('PID provider') }, onStop)
    expect(onStop).toHaveBeenCalledOnce()
    expect(monitor.summary.stopReason?.code).toBe('RESOURCE_MONITOR_ERROR')
    await monitor.stop()
  })
  it('starts only one sampling loop and delivers consecutive-error callback once', async () => {
    const sampler = vi.fn(async () => { throw new Error('unavailable') })
    const onStop = vi.fn()
    const monitor = new ResourceMonitor(config().resources, sampler)
    monitor.start(() => 222, onStop)
    monitor.start(() => 999, vi.fn())
    await vi.advanceTimersByTimeAsync(40)
    expect(sampler).toHaveBeenCalledTimes(2)
    expect(sampler).toHaveBeenLastCalledWith(222)
    expect(onStop).toHaveBeenCalledExactlyOnceWith({
      code: 'RESOURCE_MONITOR_ERROR', message: 'Resource monitor consecutive error limit reached',
    })
    await monitor.stop()
  })
})

describe('macOS default sampler with all commands mocked', () => {
  function macCommands(level = '1') {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    commands.exec.mockImplementation((binary, args, _options, callback) => {
      const output = binary.endsWith('vm_stat') ? 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 32000.\n' :
        binary.endsWith('memory_pressure') ? 'System-wide memory free percentage: 60%\n' :
          args.includes('vm.swapusage') ? 'total = 1G used = 256M free = 768M\n' :
            args.includes('kern.memorystatus_vm_pressure_level') ? level : `${process.pid} 10240\n222 20480\n`
      callback(null, output, '')
    })
  }
  it('parses vm_stat, pressure, swap and RSS using configured command timeout', async () => {
    macCommands()
    expect(await macResourceSample(222, 17)).toMatchObject({ freeMiB: 500, freePercent: 60, swapMiB: 256, pressure: 'normal', workerRssMiB: 10, engineRssMiB: 20 })
    expect(commands.exec).toHaveBeenCalledTimes(5)
    for (const call of commands.exec.mock.calls) expect(call[2]).toMatchObject({ shell: false, timeout: 17, killSignal: 'SIGTERM', maxBuffer: 65536 })
    expect(commands.exec).toHaveBeenCalledWith('/bin/ps', ['-p', `${process.pid},222`, '-o', 'pid=,rss='], expect.any(Object), expect.any(Function))
  })
  it('uses zero engine RSS only when no engine is expected', async () => {
    macCommands()
    expect((await macResourceSample(null, 20)).engineRssMiB).toBe(0)
  })
  it.each(['', '0', '3', 'unknown'])('rejects unknown pressure %j', async level => {
    macCommands(level)
    await expect(macResourceSample(222, 20)).rejects.toMatchObject({ code: 'RESOURCE_MONITOR_ERROR' })
  })
  it('rejects missing engine metrics', async () => {
    macCommands()
    await expect(macResourceSample(999, 20)).rejects.toMatchObject({ code: 'RESOURCE_MONITOR_ERROR' })
  })
  it('returns unsupported fault on Linux, never synthetic healthy metrics', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    await expect(macResourceSample(222, 20)).rejects.toMatchObject({ code: 'RESOURCE_UNSUPPORTED' })
    expect(commands.exec).not.toHaveBeenCalled()
  })
  it('rejects command failures and diagnostics without exposing raw output', async () => {
    macCommands()
    commands.exec.mockImplementation((_binary, _args, _options, callback) => {
      // Fake callback only; no subprocess is created.
      if (typeof callback === 'function') callback(Object.assign(new Error('sensitive path'), { code: 1 }), '', '')
    })
    await expect(macResourceSample(222, 20)).rejects.toMatchObject({ code: 'RESOURCE_MONITOR_ERROR', message: 'Resource command failed' })
  })
  it('rejects a zero-exit command with diagnostics', async () => {
    macCommands()
    commands.exec.mockImplementation((_binary, _args, _options, callback) => callback(null, '', 'sensitive diagnostic'))
    await expect(macResourceSample(222, 20)).rejects.toMatchObject({ code: 'RESOURCE_MONITOR_ERROR', message: 'Resource command failed' })
  })
  it('never substitutes zero metrics for missing vm_stat output', async () => {
    macCommands()
    const normal = commands.exec.getMockImplementation()!
    commands.exec.mockImplementation((binary, args, options, callback) => {
      if (binary.endsWith('vm_stat')) callback(null, '', '')
      else normal(binary, args, options, callback)
    })
    await expect(macResourceSample(222, 20)).rejects.toMatchObject({ code: 'RESOURCE_MONITOR_ERROR' })
  })
})
