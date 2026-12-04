import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { get } from 'node:http'
import { WorkerFault, faultInfo, type EngineExit, type WorkerConfig } from './contracts'

export interface EngineAdapters {
  spawn: typeof spawn
  listeners: (host: string, port: number) => Promise<number[]>
  health: (host: string, port: number, timeoutMs: number, signal?: AbortSignal) => Promise<{ sd_model_checkpoint?: unknown }>
  now: () => number
  sleep: (ms: number) => Promise<void>
}

// lsof's exit 1 means no matches ONLY with empty output and no diagnostic.
export function listeners(host: string, port: number): Promise<number[]> {
  if (host !== '127.0.0.1' || !Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.reject(new WorkerFault('ENGINE_LISTENERS_ERROR', 'Invalid listener endpoint'))
  }
  return new Promise((resolve, reject) => {
    execFile('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
      shell: false, encoding: 'utf8', timeout: 3000, killSignal: 'SIGTERM', maxBuffer: 65536,
    }, (error, stdout, stderr) => {
      if (error && !(error.code === 1 && !error.killed && !error.signal && !stdout.trim() && !stderr.trim())) {
        reject(new WorkerFault('ENGINE_LISTENERS_ERROR', 'Listener query failed'))
        return
      }
      const tokens = stdout.trim() ? stdout.trim().split(/\s+/) : []
      if (stderr.trim() || tokens.some(token => !/^[1-9]\d*$/.test(token) || !Number.isSafeInteger(Number(token)))) {
        reject(new WorkerFault('ENGINE_LISTENERS_ERROR', 'Invalid listener query result'))
      } else resolve([...new Set(tokens.map(Number))])
    })
  })
}
export default listeners

export function buildEngineArgs(config: WorkerConfig): string[] {
  const e = config.engine
  return [
    ...e.modelDirectories.flatMap(directory => ['--model-dir', directory]),
    '--diffusion-model', e.diffusionModel, '--llm', e.encoder, '--vae', e.vae,
    '--backend', `te=${e.encoderBackend}`, ...(e.vaeTiling ? ['--vae-tiling'] : []),
    '--listen-ip', e.host, '--listen-port', String(e.port),
  ]
}

function bounded<T>(operation: Promise<T>, ms: number, signal?: AbortSignal, code = 'ENGINE_TIMEOUT'): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => finish(new WorkerFault('ENGINE_ABORTED', 'Engine operation aborted'))
    const timer = setTimeout(() => finish(new WorkerFault(code, 'Engine operation deadline exceeded')), Math.max(0, ms))
    const finish = (error?: unknown, value?: T) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolve(value as T)
    }
    signal?.addEventListener('abort', abort, { once: true })
    operation.then(value => finish(undefined, value), error => finish(error))
    if (signal?.aborted) abort()
  })
}

function health(host: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<{ sd_model_checkpoint?: unknown }> {
  return new Promise((resolve, reject) => {
    let bytes = 0
    const chunks: Buffer[] = []
    const request = get({ hostname: host, port, path: '/sdapi/v1/options', agent: false, signal }, response => {
      response.on('error', reject)
      response.on('aborted', () => reject(new WorkerFault('ENGINE_HEALTH_ERROR', 'Health response aborted')))
      response.on('close', () => {
        if (!response.complete) reject(new WorkerFault('ENGINE_HEALTH_ERROR', 'Health response closed before completion'))
      })
      response.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > 65536) request.destroy(new WorkerFault('ENGINE_HEALTH_ERROR', 'Health response exceeds limit'))
        else chunks.push(chunk)
      })
      response.on('end', () => {
        try {
          if (!response.complete || response.statusCode !== 200) throw new Error()
          const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
          resolve(value)
        } catch { reject(new WorkerFault('ENGINE_HEALTH_ERROR', 'Invalid health response')) }
      })
    })
    const timer = setTimeout(() => request.destroy(new WorkerFault('ENGINE_HEALTH_TIMEOUT', 'Health request deadline exceeded')), timeoutMs)
    request.on('error', reject)
    request.on('close', () => clearTimeout(timer))
  })
}

export class EngineProcess {
  private readonly adapters: EngineAdapters
  private child: ChildProcess | null = null
  private attempted = false
  private exited = false
  private stopping = false
  private unexpectedExit = false
  private readonly unexpectedExitListeners = new Set<() => void>()
  private closePromise?: Promise<void>
  private resolveClose?: () => void
  private stopPromise?: Promise<EngineExit>
  private readonly cancel = new AbortController()
  private readonly result: EngineExit = {
    pid: null, startedAt: null, exitedAt: null, code: null, signal: null,
    closed: false, signalAttempted: false, signalSent: false, portReleased: false, error: null,
  }

  constructor(private readonly config: WorkerConfig, adapters?: Partial<EngineAdapters>) {
    this.adapters = { spawn, listeners, health, now: () => performance.now(), sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), ...adapters }
  }
  get pid(): number | null { return this.result.pid }
  get alive(): boolean { return this.pid !== null && !this.exited && !this.result.closed }
  get closed(): boolean { return this.result.closed }

  waitForClose(): Promise<void> {
    // No child exists before spawn (or after a synchronous spawn failure).
    // Once a child exists, only its real close event resolves this promise.
    return this.closePromise ?? Promise.resolve()
  }
  onUnexpectedExit(listener: () => void): () => void {
    if (this.unexpectedExit) {
      try { listener() } catch { /* Consumer failures must not undo the exit latch. */ }
      return () => {}
    }
    this.unexpectedExitListeners.add(listener)
    return () => { this.unexpectedExitListeners.delete(listener) }
  }
  private latchUnexpectedExit(): void {
    if (this.stopping || this.unexpectedExit) return
    this.unexpectedExit = true
    this.result.error = { code: 'ENGINE_EARLY_EXIT', message: 'Owned engine exited before cleanup began' }
    // Notify synchronously, after latching, so Lifecycle can stop immediately.
    const listeners = [...this.unexpectedExitListeners]
    this.unexpectedExitListeners.clear()
    for (const listener of listeners) {
      try { listener() } catch { /* Notify remaining owners even if one throws. */ }
    }
  }

  private check(signal?: AbortSignal): void {
    if (this.unexpectedExit) throw new WorkerFault('ENGINE_EARLY_EXIT', 'Owned engine exited before cleanup began')
    if (signal?.aborted || this.cancel.signal.aborted || this.stopping) throw new WorkerFault('ENGINE_ABORTED', 'Engine operation aborted')
    if (this.result.error) throw new WorkerFault(this.result.error.code, this.result.error.message)
    if (this.child && !this.alive) throw new WorkerFault('ENGINE_EARLY_EXIT', 'Engine exited before operation completed')
  }
  private async query(signal?: AbortSignal): Promise<number[]> {
    let pids: number[]
    try {
      pids = await bounded(this.adapters.listeners(this.config.engine.host, this.config.engine.port), this.config.timing.healthTimeoutMs, signal, 'ENGINE_LISTENERS_TIMEOUT')
    } catch (error) {
      if (error instanceof WorkerFault) throw error
      throw new WorkerFault('ENGINE_LISTENERS_ERROR', 'Listener query failed')
    }
    if (pids.some(pid => !Number.isSafeInteger(pid) || pid <= 0) || new Set(pids).size !== pids.length) {
      throw new WorkerFault('ENGINE_LISTENERS_ERROR', 'Invalid listener query result')
    }
    return pids
  }
  private owns(pids: number[]): boolean { return this.alive && pids.length === 1 && pids[0] === this.pid }
  private async verify(signal: AbortSignal): Promise<void> {
    this.check(signal)
    if (!this.owns(await this.query(signal))) throw new WorkerFault('ENGINE_OWNERSHIP_LOST', 'Listener is not the owned engine')
    this.check(signal)
    let options: { sd_model_checkpoint?: unknown }
    try {
      options = await bounded(this.adapters.health(this.config.engine.host, this.config.engine.port, this.config.timing.healthTimeoutMs, signal), this.config.timing.healthTimeoutMs, signal, 'ENGINE_HEALTH_TIMEOUT')
    } catch (error) {
      if (error instanceof WorkerFault) throw error
      throw new WorkerFault('ENGINE_HEALTH_ERROR', 'Engine health query failed')
    }
    this.check(signal)
    if (!this.owns(await this.query(signal))) throw new WorkerFault('ENGINE_OWNERSHIP_LOST', 'Listener ownership changed during health check')
    this.check(signal)
    if (options.sd_model_checkpoint !== this.config.engine.checkpoint) throw new WorkerFault('ENGINE_CHECKPOINT_MISMATCH', 'Engine checkpoint does not match configuration')
  }

  async start(signal?: AbortSignal): Promise<void> {
    if (this.attempted || this.stopping) throw new WorkerFault('ENGINE_ALREADY_STARTED', 'Engine start is one-shot')
    this.attempted = true
    const abort = () => this.cancel.abort()
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    const deadline = this.adapters.now() + this.config.timing.startupTimeoutMs
    const run = async () => {
      this.check(signal)
      if ((await this.query(this.cancel.signal)).length) throw new WorkerFault('ENGINE_PORT_OCCUPIED', 'Configured engine port is occupied')
      this.check(signal)
      // One spawn site, no shell, no restart. Drain pipes without retaining arbitrary output.
      try {
        this.child = this.adapters.spawn(this.config.engine.executable, buildEngineArgs(this.config), {
          shell: false, stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch { throw new WorkerFault('ENGINE_SPAWN_ERROR', 'Engine spawn failed') }
      this.closePromise = new Promise(resolve => { this.resolveClose = resolve })
      this.result.pid = this.child.pid ?? null
      this.result.startedAt = this.pid === null ? null : new Date().toISOString()
      this.child.on('error', () => {
        if (!this.unexpectedExit) this.result.error = { code: this.pid === null ? 'ENGINE_SPAWN_ERROR' : 'ENGINE_PROCESS_ERROR', message: 'Owned engine process operation failed' }
        if (this.result.signalAttempted) this.result.signalSent = false
      })
      this.child.on('exit', (code, exitSignal) => {
        this.exited = true
        Object.assign(this.result, { code, signal: exitSignal, exitedAt: new Date().toISOString() })
        this.latchUnexpectedExit()
      })
      this.child.on('close', (code, exitSignal) => {
        this.exited = true
        Object.assign(this.result, { closed: true, code, signal: exitSignal, exitedAt: this.result.exitedAt ?? new Date().toISOString() })
        this.resolveClose?.()
        this.resolveClose = undefined
        this.latchUnexpectedExit()
      })
      this.child.stdout?.resume()
      this.child.stderr?.resume()
      if (this.pid === null) throw new WorkerFault('ENGINE_SPAWN_ERROR', 'Engine spawn returned no PID')
      while (true) {
        this.check(signal)
        if (this.adapters.now() >= deadline) throw new WorkerFault('ENGINE_STARTUP_TIMEOUT', 'Engine startup deadline exceeded')
        const pids = await this.query(this.cancel.signal)
        this.check(signal)
        if (pids.some(pid => pid !== this.pid)) throw new WorkerFault('ENGINE_OWNERSHIP_LOST', 'Foreign listener appeared during startup')
        if (pids.length) {
          try { await this.verify(this.cancel.signal); return } catch (error) {
            if (error instanceof WorkerFault && !['ENGINE_HEALTH_ERROR', 'ENGINE_HEALTH_TIMEOUT'].includes(error.code)) throw error
            this.check(signal)
          }
        }
        await bounded(this.adapters.sleep(this.config.timing.healthPollMs), Math.max(0, deadline - this.adapters.now()), this.cancel.signal, 'ENGINE_STARTUP_TIMEOUT')
      }
    }
    try {
      await bounded(run(), this.config.timing.startupTimeoutMs, this.cancel.signal, 'ENGINE_STARTUP_TIMEOUT')
    } catch (error) {
      this.cancel.abort()
      this.result.error ??= faultInfo(error)
      await this.stop()
      throw error
    } finally { signal?.removeEventListener('abort', abort) }
  }

  async assertOwned(): Promise<void> {
    if (this.unexpectedExit) throw new WorkerFault('ENGINE_EARLY_EXIT', 'Owned engine exited before cleanup began')
    if (!this.child || !this.alive) throw new WorkerFault('ENGINE_NOT_ALIVE', 'No live owned engine')
    await this.verify(this.cancel.signal)
  }

  stop(): Promise<EngineExit> {
    if (!this.stopPromise) {
      this.stopping = true
      this.cancel.abort()
      this.stopPromise = this.cleanup()
    }
    return this.stopPromise
  }
  private async cleanup(): Promise<EngineExit> {
    if (this.child && this.alive && !this.result.signalAttempted) {
      this.result.signalAttempted = true
      try { this.result.signalSent = this.child.kill('SIGTERM') === true && this.result.error?.code !== 'ENGINE_PROCESS_ERROR' }
      catch { this.result.error = { code: 'ENGINE_SIGNAL_ERROR', message: 'Owned engine termination signal failed' } }
    }
    const cancel = new AbortController()
    const deadline = this.adapters.now() + this.config.timing.cleanupTimeoutMs
    const run = async () => {
      while (true) {
        try {
          const pids = await this.query(cancel.signal)
          if (cancel.signal.aborted) return
          this.result.portReleased = pids.length === 0
        } catch {
          if (cancel.signal.aborted) return
          // A failed query never proves port release. Continue bounded supervision.
          this.result.portReleased = false
        }
        if ((!this.child || this.result.closed) && this.result.portReleased) return
        if (this.adapters.now() >= deadline) throw new WorkerFault('ENGINE_CLEANUP_TIMEOUT', 'Engine cleanup incomplete: close or port release not confirmed')
        await bounded(this.adapters.sleep(this.config.timing.portPollMs), Math.max(0, deadline - this.adapters.now()), cancel.signal, 'ENGINE_CLEANUP_TIMEOUT')
      }
    }
    try { await bounded(run(), this.config.timing.cleanupTimeoutMs, undefined, 'ENGINE_CLEANUP_TIMEOUT') }
    catch (error) { this.result.error = faultInfo(error) }
    finally { cancel.abort() }
    return { ...this.result }
  }
}
