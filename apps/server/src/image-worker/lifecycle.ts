import { randomUUID } from 'node:crypto'
import { validateConfig, validateRuntimePaths } from './config'
import { WorkerFault, faultInfo, type EngineExit, type RequestResult, type WorkerConfig, type WorkerError, type WorkerReport } from './contracts'
import { EngineProcess } from './engine'
import { ImageRequestExecutor, executionConfigDigest, requestDigest } from './executor'
import { ResourceMonitor } from './resources'
import { EvidenceStore } from './storage'
import { ImageResultValidator } from './validator'

export interface LifecycleDependencies {
  engine: Pick<EngineProcess, 'start' | 'assertOwned' | 'stop' | 'pid' | 'alive'> &
    Partial<Pick<EngineProcess, 'onUnexpectedExit' | 'closed' | 'waitForClose'>>
  resources: Pick<ResourceMonitor, 'start' | 'sample' | 'stop' | 'summary' | 'allowed'> &
    Partial<Pick<ResourceMonitor, 'isAllowedFor'>>
  store: EvidenceStore
  executor: Pick<ImageRequestExecutor, 'execute'>
  preflight: (config: WorkerConfig) => void
}

/** Finite technical queue, not a Task scheduler. Import and construction have no IO. */
export class WorkerLifecycle {
  readonly workerRunId = randomUUID()
  readonly config: WorkerConfig
  private readonly deps: LifecycleDependencies
  private readonly abort = new AbortController()
  private stopReason: WorkerError | null = null
  private running = false

  constructor(config: unknown, overrides: Partial<LifecycleDependencies> = {}) {
    this.config = validateConfig(config)
    const store = overrides.store ?? new EvidenceStore(this.config.evidenceRoot)
    const engine = overrides.engine ?? new EngineProcess(this.config)
    this.deps = {
      engine, store, resources: overrides.resources ?? new ResourceMonitor(this.config.resources),
      executor: overrides.executor ?? new ImageRequestExecutor(this.config, store, this.workerRunId, () => engine.pid),
      preflight: overrides.preflight ?? validateRuntimePaths,
    }
  }

  requestStop(reason: WorkerError = { code: 'WORKER_STOPPED', message: 'Worker stop requested' }): void {
    this.stopReason ??= reason
    this.abort.abort()
  }

  get hasUnclosedEngine(): boolean {
    return this.deps.engine.pid !== null && this.deps.engine.closed === false
  }
  async waitForEngineClose(): Promise<void> { await this.deps.engine.waitForClose?.() }

  async run(): Promise<WorkerReport> {
    if (this.running) throw new WorkerFault('WORKER_RUN_ONCE', 'Worker lifecycle is one-shot')
    this.running = true
    const startedAt = new Date().toISOString()
    const results: RequestResult[] = []
    let watcher: ReturnType<typeof setInterval> | undefined
    let unsubscribe: (() => void) | undefined
    let currentOperation: string | null = null
    let engineExit: EngineExit = {
      pid: null, startedAt: null, exitedAt: null, code: null, signal: null, closed: false,
      signalAttempted: false, signalSent: false, portReleased: false, error: null,
    }
    let storeReady = false
    try {
      this.deps.store.initialize()
      this.deps.store.claimRun(this.workerRunId)
      storeReady = true
      this.check()
      this.deps.preflight(this.config)
      // Resource gate before spawning, then keep monitoring throughout startup/run.
      this.deps.resources.start(() => this.deps.engine.pid, reason => this.requestStop(reason))
      await this.deps.resources.sample(null)
      if (!this.resourceAllows(null)) throw new WorkerFault('RESOURCE_NOT_READY', 'No reliable resource sample permits work')
      unsubscribe = this.deps.engine.onUnexpectedExit?.(() => this.requestStop({
        code: 'ENGINE_EARLY_EXIT', message: 'Owned engine exited unexpectedly',
      }))
      await this.deps.engine.start(this.abort.signal)
      watcher = setInterval(() => {
        if (!this.deps.engine.alive) this.requestStop({ code: 'ENGINE_EARLY_EXIT', message: 'Owned engine exited during execution' })
      }, this.config.timing.healthPollMs)
      for (const request of this.config.requests) {
        this.check()
        await this.deps.resources.sample(this.deps.engine.pid)
        if (!this.resourceAllows(this.deps.engine.pid)) throw new WorkerFault('RESOURCE_NOT_READY', 'Resource gate does not permit another request')
        await this.deps.engine.assertOwned()
        this.check()
        // Health GETs await IO; resource freshness/error state can change meanwhile.
        if (!this.resourceAllows(this.deps.engine.pid)) {
          throw new WorkerFault('RESOURCE_NOT_READY', 'Resource gate changed during engine health verification')
        }
        currentOperation = request.operationId
        const result = await this.deps.executor.execute(request, this.abort.signal)
        results.push(result)
        currentOperation = null
        if (result.outcome === 'UNKNOWN_OUTCOME') this.requestStop({
          code: 'UNKNOWN_OUTCOME', message: 'Unreconciled request blocks further generation',
        })
        else if (result.outcome !== 'SUCCEEDED') this.requestStop({
          code: result.error?.code ?? 'REQUEST_STOPPED', message: 'Request did not succeed; finite queue stopped',
        })
        this.check()
      }
    } catch (error) {
      this.requestStop(faultInfo(error))
    } finally {
      clearInterval(watcher)
      unsubscribe?.()
      if (this.deps.engine.pid !== null && !this.deps.engine.alive && !this.stopReason) {
        this.requestStop({ code: 'ENGINE_EARLY_EXIT', message: 'Owned engine exited before cleanup' })
      }
      // No new sampling during cleanup; cleanup failure cannot contaminate work success.
      await this.deps.resources.stop().catch(error => this.requestStop(faultInfo(error)))
      try { engineExit = await this.deps.engine.stop() }
      catch (error) { engineExit.error = faultInfo(error) }
    }
    // Prefer persisted facts over guesses after an uncertain final commit.
    for (const request of this.config.requests) {
      if (results.some(result => result.operationId === request.operationId)) continue
      let saved: RequestResult | null = null
      let evidenceError = false
      if (storeReady) {
        try {
          saved = this.deps.store.readOperation(request.operationId)
          if (saved && (saved.executionConfigDigest !== executionConfigDigest(this.config) ||
            saved.requestDigest !== requestDigest(this.config, request))) {
            throw new WorkerFault('EXECUTION_CONFIG_CONFLICT', 'Existing operation does not match execution configuration')
          }
          if (saved?.outcome === 'SUCCEEDED') {
            if (!saved.image) throw new WorkerFault('EVIDENCE_INVALID', 'Successful operation has no image evidence')
            new ImageResultValidator(this.config.parameters).validateFile(saved.image.path, saved.image)
          }
        } catch {
          saved = null
          evidenceError = true
          this.stopReason ??= { code: 'EVIDENCE_UNKNOWN', message: 'Operation evidence unavailable; no resubmission permitted' }
        }
      }
      if (saved) results.push({ ...saved, existing: true })
      else results.push({
        workerRunId: this.workerRunId, operationId: request.operationId,
        outcome: evidenceError || (currentOperation === request.operationId && this.stopReason?.code === 'EVIDENCE_UNKNOWN') ? 'UNKNOWN_OUTCOME' : 'NOT_SUBMITTED',
        submission: evidenceError || (currentOperation === request.operationId && this.stopReason?.code === 'EVIDENCE_UNKNOWN') ? 'MAY_HAVE_BEEN_SENT' : 'NOT_SENT',
        enginePid: this.deps.engine.pid, startedAt, endedAt: new Date().toISOString(), httpStatus: null,
        durationMs: 0, requestDigest: requestDigest(this.config, request),
        executionConfigDigest: executionConfigDigest(this.config),
        responsePath: null, responseSha256: null, image: null,
        error: this.stopReason,
      })
    }
    const report: WorkerReport = {
      schema: 'locmodel-image-worker-report/v1', workerRunId: this.workerRunId, startedAt, endedAt: new Date().toISOString(),
      complete: !this.stopReason && !engineExit.error && engineExit.closed && engineExit.portReleased &&
        results.length === this.config.requests.length && results.every(result => result.outcome === 'SUCCEEDED'),
      stopReason: this.stopReason ?? engineExit.error, results,
      resources: this.deps.resources.summary, engineExit,
    }
    if (storeReady) {
      try { this.deps.store.saveReport(report) }
      catch {
        report.complete = false
        report.stopReason = { code: 'EVIDENCE_UNKNOWN', message: 'Final report persistence unconfirmed; existing evidence retained' }
      }
    }
    return report
  }

  private check(): void {
    if (this.abort.signal.aborted) throw new WorkerFault(this.stopReason?.code ?? 'WORKER_STOPPED', 'Worker stopped accepting new requests')
  }
  private resourceAllows(pid: number | null): boolean {
    return this.deps.resources.isAllowedFor?.(pid) ?? this.deps.resources.allowed
  }
}
