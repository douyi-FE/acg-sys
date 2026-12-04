import { execFile } from 'node:child_process'
import { WorkerFault, type ResourceSample, type ResourceSummary, type WorkerConfig, type WorkerError } from './contracts'

function command(binary: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { shell: false, encoding: 'utf8', timeout, killSignal: 'SIGTERM', maxBuffer: 65536 }, (error, stdout, stderr) => {
      if (error || stderr.trim()) reject(new WorkerFault('RESOURCE_MONITOR_ERROR', 'Resource command failed'))
      else resolve(stdout)
    })
  })
}

// Raw command output is parsed locally, never exposed in the summary or persisted.
export async function macResourceSample(enginePid: number | null, timeoutMs: number): Promise<ResourceSample> {
  if (process.platform !== 'darwin') throw new WorkerFault('RESOURCE_UNSUPPORTED', 'Resource monitoring requires macOS')
  if (enginePid !== null && (!Number.isSafeInteger(enginePid) || enginePid <= 0)) throw new WorkerFault('RESOURCE_MONITOR_ERROR', 'Invalid engine PID')
  const [vm, pressure, swap, level, ps] = await Promise.all([
    command('/usr/bin/vm_stat', [], timeoutMs),
    command('/usr/bin/memory_pressure', [], timeoutMs),
    command('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], timeoutMs),
    command('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], timeoutMs),
    command('/bin/ps', ['-p', enginePid === null ? String(process.pid) : `${process.pid},${enginePid}`, '-o', 'pid=,rss='], timeoutMs),
  ])
  const pageSize = Number(vm.match(/page size of (\d+) bytes/i)?.[1])
  const freePages = Number(vm.match(/^Pages free:\s*(\d+)\./m)?.[1])
  const percent = Number(pressure.match(/free percentage:\s*(\d+(?:\.\d+)?)%/i)?.[1])
  const used = swap.match(/used\s*=\s*(\d+(?:\.\d+)?)([MGK])\b/i)
  const pressureName = ({ '1': 'normal', '2': 'warning', '4': 'critical' } as const)[level.trim() as '1' | '2' | '4']
  const rows = ps.trim().split('\n').map(line => line.trim().split(/\s+/).map(Number))
  const rss = (pid: number) => {
    const row = rows.find(row => row[0] === pid)
    if (!row || row.length !== 2 || !Number.isFinite(row[1]) || row[1] < 0) throw new WorkerFault('RESOURCE_MONITOR_ERROR', 'Required process metrics unavailable')
    return row[1] / 1024
  }
  const sample: ResourceSample = {
    at: new Date().toISOString(), monoMs: performance.now(),
    freeMiB: freePages * pageSize / 1048576, freePercent: percent, pressure: pressureName,
    swapMiB: used ? Number(used[1]) * ({ M: 1, G: 1024, K: 1 / 1024 }[used[2].toUpperCase()] ?? NaN) : NaN,
    workerRssMiB: rss(process.pid), engineRssMiB: enginePid === null ? 0 : rss(enginePid),
  }
  if (!Number.isFinite(pageSize) || pageSize <= 0) throw new WorkerFault('RESOURCE_MONITOR_ERROR', 'Invalid memory page size')
  validateSample(sample)
  return sample
}

function validateSample(sample: ResourceSample): void {
  if (!sample || !['normal', 'warning', 'critical'].includes(sample.pressure) ||
    !Number.isFinite(Date.parse(sample.at)) ||
    ![sample.monoMs, sample.freeMiB, sample.freePercent, sample.swapMiB, sample.workerRssMiB, sample.engineRssMiB].every(n => Number.isFinite(n) && n >= 0) ||
    sample.freePercent > 100) throw new WorkerFault('RESOURCE_MONITOR_ERROR', 'Invalid or unknown resource metrics')
}

export class ResourceMonitor {
  private readonly sampler: (enginePid: number | null) => Promise<ResourceSample>
  private readonly state: ResourceSummary = {
    samples: 0, errors: 0, consecutiveErrors: 0, last: null, minimumFreeMiB: null,
    maximumSwapMiB: null, maximumWorkerRssMiB: null, maximumEngineRssMiB: null, stopReason: null,
  }
  private stopped = false
  private started = false
  private active?: Promise<void>
  private activePid: number | null | undefined
  private lastSamplePid: number | null | undefined
  // Keep the underlying sampler busy even after its public deadline expires.
  private collecting = false
  private timer?: ReturnType<typeof setInterval>
  private watchdog?: ReturnType<typeof setInterval>
  private lastSuccess = performance.now()
  private onStop?: (reason: WorkerError) => void

  constructor(private readonly config: WorkerConfig['resources'], sampler?: (enginePid: number | null) => Promise<ResourceSample>) {
    this.sampler = sampler ?? (pid => macResourceSample(pid, config.sampleTimeoutMs))
  }
  get summary(): ResourceSummary { return structuredClone(this.state) }
  get allowed(): boolean {
    return !this.stopped && !this.state.stopReason && !this.collecting && !this.active && this.state.samples > 0 &&
      this.state.consecutiveErrors === 0 && performance.now() - this.lastSuccess <= this.config.maxGapMs
  }
  isAllowedFor(enginePid: number | null): boolean {
    return this.allowed && this.lastSamplePid === enginePid
  }
  private fail(code: string, message: string): void {
    if (this.stopped || this.state.stopReason) return
    this.state.stopReason = { code, message }
    clearInterval(this.timer)
    clearInterval(this.watchdog)
    try { this.onStop?.({ ...this.state.stopReason }) }
    catch { /* Safety latch remains set even if the consumer callback fails. */ }
  }
  start(enginePid: () => number | null, onStop: (reason: WorkerError) => void): void {
    if (this.started || this.stopped || this.state.stopReason) return
    this.started = true
    this.onStop = onStop
    this.lastSuccess = performance.now()
    const tick = () => {
      if (this.stopped || this.state.stopReason) return
      try { void this.sample(enginePid()) }
      catch { this.fail('RESOURCE_MONITOR_ERROR', 'Resource PID provider failed') }
    }
    this.timer = setInterval(tick, this.config.intervalMs)
    this.watchdog = setInterval(() => {
      if (performance.now() - this.lastSuccess > this.config.maxGapMs) this.fail('RESOURCE_SAMPLE_GAP', 'Resource sample freshness deadline exceeded')
    }, Math.max(1, Math.min(this.config.intervalMs, this.config.maxGapMs)))
    tick()
  }
  sample(enginePid: number | null): Promise<void> {
    if (this.stopped || this.state.stopReason) return Promise.resolve()
    if (this.active) {
      if (this.activePid === enginePid) return this.active
      // A null/other-PID sample cannot satisfy this request. Wait, then re-enter
      // the same coalescing gate so concurrent requests still never overlap.
      return this.active.then(() => this.sample(enginePid))
    }
    if (this.collecting) return Promise.resolve()
    this.activePid = enginePid
    this.active = this.collect(enginePid).finally(() => {
      this.active = undefined
      this.activePid = undefined
    })
    return this.active
  }
  private async collect(enginePid: number | null): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (performance.now() - this.lastSuccess > this.config.maxGapMs) {
        this.fail('RESOURCE_SAMPLE_GAP', 'Resource sample freshness deadline exceeded')
        return
      }
      this.collecting = true
      const operation = Promise.resolve().then(() => {
        if (this.stopped || this.state.stopReason) throw new WorkerFault('RESOURCE_STOPPED', 'Resource monitor stopped')
        return this.sampler(enginePid)
      })
      // Both fulfillment and rejection drain late operations without updating state.
      operation.then(() => { this.collecting = false }, () => { this.collecting = false })
      const value = await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new WorkerFault('RESOURCE_SAMPLE_TIMEOUT', 'Resource sample deadline exceeded')), this.config.sampleTimeoutMs)
        }),
      ])
      if (this.stopped || this.state.stopReason) return
      validateSample(value)
      if (performance.now() - this.lastSuccess > this.config.maxGapMs) {
        this.fail('RESOURCE_SAMPLE_GAP', 'Resource sample freshness deadline exceeded')
        return
      }
      // Copy only contract fields; injected samplers cannot leak raw diagnostics.
      const sample: ResourceSample = {
        at: value.at, monoMs: value.monoMs, freeMiB: value.freeMiB, freePercent: value.freePercent,
        pressure: value.pressure, swapMiB: value.swapMiB, workerRssMiB: value.workerRssMiB, engineRssMiB: value.engineRssMiB,
      }
      this.state.samples++
      this.state.consecutiveErrors = 0
      this.state.last = sample
      this.lastSamplePid = enginePid
      this.lastSuccess = performance.now()
      this.state.minimumFreeMiB = Math.min(this.state.minimumFreeMiB ?? Infinity, sample.freeMiB)
      this.state.maximumSwapMiB = Math.max(this.state.maximumSwapMiB ?? 0, sample.swapMiB)
      this.state.maximumWorkerRssMiB = Math.max(this.state.maximumWorkerRssMiB ?? 0, sample.workerRssMiB)
      this.state.maximumEngineRssMiB = Math.max(this.state.maximumEngineRssMiB ?? 0, sample.engineRssMiB)
      if (sample.freeMiB < this.config.minimumFreeMiB || sample.freePercent < this.config.minimumFreePercent ||
        sample.swapMiB > this.config.maximumSwapMiB || sample.workerRssMiB > this.config.maximumWorkerRssMiB ||
        sample.engineRssMiB > this.config.maximumEngineRssMiB ||
        (sample.pressure !== 'normal' && this.config.stopOnPressure.includes(sample.pressure))) {
        this.fail('RESOURCE_LIMIT', 'Configured resource safety threshold reached')
      }
    } catch (error) {
      if (this.stopped || this.state.stopReason) return
      this.state.errors++
      this.state.consecutiveErrors++
      if (error instanceof WorkerFault && error.code === 'RESOURCE_SAMPLE_TIMEOUT') this.fail(error.code, error.message)
      else if (this.state.consecutiveErrors >= this.config.maxConsecutiveErrors) this.fail('RESOURCE_MONITOR_ERROR', 'Resource monitor consecutive error limit reached')
    } finally { clearTimeout(timer) }
  }
  async stop(): Promise<void> {
    this.stopped = true
    clearInterval(this.timer)
    clearInterval(this.watchdog)
    await this.active
  }
}
