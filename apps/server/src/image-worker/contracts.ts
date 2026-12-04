import type { PngInfo } from '../assets/png'

export interface WorkerConfig {
  schema: 'locmodel-image-worker/v1'
  evidenceRoot: string
  engine: {
    executable: string
    modelDirectories: string[]
    diffusionModel: string
    encoder: string
    vae: string
    checkpoint: string
    host: '127.0.0.1'
    port: number
    encoderBackend: 'cpu'
    vaeTiling: boolean
  }
  parameters: {
    width: number
    height: number
    steps: number
    cfg_scale: number
    seed: number
    batch_size: 1
    sampler_name: 'euler' | 'euler_a' | 'heun' | 'dpm2' | 'dpm++2s_a' | 'dpm++2m' | 'lcm'
    scheduler: 'normal' | 'karras' | 'exponential' | 'sgm_uniform' | 'simple'
  }
  timing: {
    healthTimeoutMs: number
    startupTimeoutMs: number
    healthPollMs: number
    requestTimeoutMs: number
    cleanupTimeoutMs: number
    portPollMs: number
  }
  resources: {
    intervalMs: number
    sampleTimeoutMs: number
    maxGapMs: number
    maxConsecutiveErrors: number
    minimumFreeMiB: number
    minimumFreePercent: number
    maximumSwapMiB: number
    maximumWorkerRssMiB: number
    maximumEngineRssMiB: number
    stopOnPressure: ('warning' | 'critical')[]
  }
  requests: { operationId: string; prompt: string; negativePrompt?: string }[]
}

export type TechnicalOutcome = 'SUCCEEDED' | 'FAILED' | 'UNKNOWN_OUTCOME' | 'NOT_SUBMITTED'
export interface WorkerError { code: string; message: string }
export interface ImageResult extends PngInfo { path: string }
export interface RequestResult {
  workerRunId: string
  operationId: string
  outcome: TechnicalOutcome
  enginePid: number | null
  startedAt: string
  endedAt: string | null
  submission: 'NOT_SENT' | 'MAY_HAVE_BEEN_SENT' | 'RESPONSE_RECEIVED'
  httpStatus: number | null
  durationMs: number
  requestDigest: string
  executionConfigDigest?: string
  responsePath: string | null
  responseSha256: string | null
  image: ImageResult | null
  error: WorkerError | null
  existing?: boolean
}
export interface ResourceSample {
  at: string
  monoMs: number
  freeMiB: number
  freePercent: number
  pressure: 'normal' | 'warning' | 'critical'
  swapMiB: number
  workerRssMiB: number
  engineRssMiB: number
}
export interface ResourceSummary {
  samples: number
  errors: number
  consecutiveErrors: number
  last: ResourceSample | null
  minimumFreeMiB: number | null
  maximumSwapMiB: number | null
  maximumWorkerRssMiB: number | null
  maximumEngineRssMiB: number | null
  stopReason: WorkerError | null
}
export interface EngineExit {
  pid: number | null
  startedAt: string | null
  exitedAt: string | null
  code: number | null
  signal: string | null
  closed: boolean
  signalAttempted: boolean
  signalSent: boolean
  portReleased: boolean
  error: WorkerError | null
}
export interface WorkerReport {
  schema: 'locmodel-image-worker-report/v1'
  workerRunId: string
  startedAt: string
  endedAt: string
  complete: boolean
  stopReason: WorkerError | null
  results: RequestResult[]
  resources: ResourceSummary
  engineExit: EngineExit
}
export class WorkerFault extends Error {
  constructor(public readonly code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'WorkerFault'
  }
}
export const faultInfo = (error: unknown): WorkerError => ({
  code: error instanceof WorkerFault ? error.code : 'WORKER_ERROR',
  // Do not expose paths, prompts, credentials or arbitrary engine output.
  message: error instanceof WorkerFault ? error.message : 'Worker technical operation failed; evidence retained',
})
