import * as http from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { faultInfo, WorkerFault } from './contracts'
import type { RequestResult, WorkerConfig } from './contracts'
import { EvidenceStore } from './storage'
import { IMAGE_RESPONSE_MAX_BYTES, ImageResultValidator } from './validator'

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
interface Reply { status: number | null; body: Buffer; complete: boolean; error: string | null }
// Structural compatibility until the shared contract adds its optional field.
type ExecutionResult = RequestResult & { executionConfigDigest?: string }

function requestBody(config: WorkerConfig, request: WorkerConfig['requests'][number]): Buffer {
  const p = config.parameters
  return Buffer.from(JSON.stringify({
    prompt: request.prompt, negative_prompt: request.negativePrompt ?? '',
    width: p.width, height: p.height, steps: p.steps, cfg_scale: p.cfg_scale,
    seed: p.seed, batch_size: p.batch_size, sampler_name: p.sampler_name, scheduler: p.scheduler,
  }))
}

/** SHA-256 of the exact fixed-order JSON POST body, also usable by lifecycle fallback. */
export function requestDigest(config: WorkerConfig, request: WorkerConfig['requests'][number]): string {
  return sha(requestBody(config, request))
}

/** Execution identity is separate from wire parameters. Array order is significant. */
export function executionConfigDigest(config: WorkerConfig): string {
  const e = config.engine
  return sha(Buffer.from(JSON.stringify({
    executable: e.executable, modelDirectories: e.modelDirectories,
    diffusionModel: e.diffusionModel, encoder: e.encoder, vae: e.vae, checkpoint: e.checkpoint,
    encoderBackend: e.encoderBackend, vaeTiling: e.vaeTiling, host: e.host, port: e.port,
    protocol: 'http:', method: 'POST', endpoint: '/sdapi/v1/txt2img',
  })))
}

export class ImageRequestExecutor {
  private active = false
  constructor(
    private readonly config: WorkerConfig,
    private readonly store: EvidenceStore,
    private readonly workerRunId: string,
    private readonly enginePid: () => number | null,
  ) {}

  async execute(request: WorkerConfig['requests'][number], signal?: AbortSignal): Promise<RequestResult> {
    if (this.active) throw new WorkerFault('REQUEST_ACTIVE', 'Only one request may be active')
    this.active = true
    try { return await this.perform(request, signal) } finally { this.active = false }
  }

  private async perform(request: WorkerConfig['requests'][number], signal?: AbortSignal): Promise<RequestResult> {
    const body = requestBody(this.config, request)
    const digest = sha(body)
    const configDigest = executionConfigDigest(this.config)
    const existing = this.store.readOperation(request.operationId) as ExecutionResult | null
    if (existing) {
      if (!existing.executionConfigDigest || existing.executionConfigDigest !== configDigest) {
        throw new WorkerFault('EXECUTION_CONFIG_CONFLICT', 'Operation execution configuration is missing or differs; do not resubmit')
      }
      if (existing.requestDigest !== digest) throw new WorkerFault('OPERATION_DIGEST_CONFLICT', 'Operation was already claimed with another request')
      if (existing.outcome === 'SUCCEEDED') {
        try {
          if (!existing.image) throw new Error('Missing successful image evidence')
          new ImageResultValidator(this.config.parameters).validateFile(existing.image.path, existing.image)
        } catch (error) {
          throw new WorkerFault('EVIDENCE_INVALID', 'Existing successful image evidence cannot be verified; do not resubmit', { cause: error })
        }
      }
      return { ...existing, existing: true }
    }
    if (this.config.engine.host !== '127.0.0.1' || !Number.isInteger(this.config.engine.port) ||
      this.config.engine.port < 1 || this.config.engine.port > 65535 ||
      !Number.isSafeInteger(this.config.timing.requestTimeoutMs) || this.config.timing.requestTimeoutMs <= 0 ||
      typeof request.prompt !== 'string' || !request.operationId ||
      this.config.parameters.batch_size !== 1 ||
      !Number.isSafeInteger(this.config.parameters.width) || this.config.parameters.width < 1 ||
      !Number.isSafeInteger(this.config.parameters.height) || this.config.parameters.height < 1 ||
      !Number.isSafeInteger(this.config.parameters.steps) || this.config.parameters.steps < 1 ||
      !Number.isFinite(this.config.parameters.cfg_scale) || !Number.isSafeInteger(this.config.parameters.seed) ||
      !['euler', 'euler_a', 'heun', 'dpm2', 'dpm++2s_a', 'dpm++2m', 'lcm'].includes(this.config.parameters.sampler_name) ||
      !['normal', 'karras', 'exponential', 'sgm_uniform', 'simple'].includes(this.config.parameters.scheduler) ||
      (request.negativePrompt !== undefined && typeof request.negativePrompt !== 'string')) {
      throw new WorkerFault('REQUEST_INVALID', 'Invalid loopback image request configuration')
    }
    const started = performance.now()
    let result: ExecutionResult = {
      workerRunId: this.workerRunId, operationId: request.operationId,
      outcome: 'NOT_SUBMITTED', submission: 'NOT_SENT', enginePid: this.enginePid(),
      startedAt: new Date().toISOString(), endedAt: null, httpStatus: null,
      durationMs: 0, requestDigest: digest, executionConfigDigest: configDigest,
      responsePath: null, responseSha256: null, image: null, error: null,
    }
    this.store.reserveOperation(request.operationId, digest, result)
    const token = randomUUID()
    try {
      this.store.writeEvidence(`${token}-request.json`, body)
      this.store.writeEvidence(`${token}-request-sha256.txt`, Buffer.from(digest))
      if (signal?.aborted) {
        result = { ...result, endedAt: new Date().toISOString(), durationMs: performance.now() - started,
          error: { code: 'REQUEST_ABORTED', message: 'Request cancelled before submission' } }
        this.store.saveOperation(result)
        return result
      }
      result = { ...result, submission: 'MAY_HAVE_BEEN_SENT', outcome: 'UNKNOWN_OUTCOME' }
      // MUST be durable before constructing ClientRequest, connecting, or end().
      this.store.saveOperation(result)
    } catch (error) {
      // No POST was constructed. Do not try to overwrite an uncertain commit.
      if (error instanceof WorkerFault && error.code === 'EVIDENCE_UNKNOWN') throw error
      throw new WorkerFault('EVIDENCE_INVALID', 'Request evidence could not be committed; no request submitted', { cause: error })
    }
    const reply = await this.send(body, signal)
    result = { ...result, httpStatus: reply.status, durationMs: performance.now() - started,
      endedAt: new Date().toISOString(),
      submission: reply.complete ? 'RESPONSE_RECEIVED' : 'MAY_HAVE_BEEN_SENT' }
    try {
      // Preserve even an empty/partial response. No response body reaches business storage.
      result.responsePath = this.store.writeEvidence(`${token}-response${reply.complete ? '' : '-partial'}.bin`, reply.body)
      result.responseSha256 = sha(reply.body)
      if (!reply.complete) {
        result.error = { code: reply.error ?? 'HTTP_INCOMPLETE', message: 'Request outcome is uncertain; response evidence retained' }
      } else if (reply.status !== 200) {
        result.outcome = 'FAILED'
        result.error = { code: 'HTTP_STATUS', message: 'Engine returned a complete non-success response; no retry' }
      } else {
        const validator = new ImageResultValidator(this.config.parameters)
        const validated = validator.validateResponse(reply.status, reply.body)
        const path = this.store.writeEvidence(`${token}-image.png`, validated.bytes)
        result.image = validator.validateFile(path, validated.info)
        result.outcome = 'SUCCEEDED'
      }
    } catch (error) {
      result = { ...result, outcome: 'UNKNOWN_OUTCOME', image: null, error: faultInfo(error) }
      if (!(error instanceof WorkerFault && error.code === 'IMAGE_INVALID')) {
        result.error = { code: 'EVIDENCE_UNKNOWN', message: 'Response archival is uncertain; available evidence retained' }
      }
    }
    try { this.store.saveOperation(result) } catch (error) {
      // Never overwrite a possibly newer snapshot with an old in-memory result.
      throw new WorkerFault('EVIDENCE_UNKNOWN', 'Final evidence could not be confirmed; outcome unknown and evidence retained', { cause: error })
    }
    return result
  }

  private send(body: Buffer, signal?: AbortSignal): Promise<Reply> {
    return new Promise(resolve => {
      let request: http.ClientRequest | undefined, response: http.IncomingMessage | undefined
      let settled = false, status: number | null = null, received = 0
      let length: number | null = null
      const chunks: Buffer[] = []
      const finish = (complete: boolean, error: string | null) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        resolve({ status, body: Buffer.concat(chunks, received), complete, error })
        if (!complete) { response?.destroy(); request?.destroy() }
      }
      const abort = () => finish(false, 'REQUEST_ABORTED')
      const timer = setTimeout(() => finish(false, 'REQUEST_TIMEOUT'), this.config.timing.requestTimeoutMs)
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) { abort(); return }
      try {
        request = http.request({
          host: '127.0.0.1', port: this.config.engine.port, path: '/sdapi/v1/txt2img',
          method: 'POST', agent: false,
          headers: { 'Content-Type': 'application/json', 'Content-Length': body.length, Connection: 'close' },
        }, incoming => {
          response = incoming
          status = incoming.statusCode ?? null
          const declared = incoming.headers['content-length']
          if (declared !== undefined) {
            if (!/^(0|[1-9][0-9]*)$/.test(declared) ||
              !Number.isSafeInteger(Number(declared)) || Number(declared) > IMAGE_RESPONSE_MAX_BYTES) {
              finish(false, 'HTTP_LENGTH'); return
            }
            length = Number(declared)
          }
          if (incoming.headers['content-encoding'] && incoming.headers['content-encoding'] !== 'identity') {
            finish(false, 'HTTP_ENCODING'); return
          }
          incoming.on('data', (chunk: Buffer) => {
            if (settled) return
            const available = IMAGE_RESPONSE_MAX_BYTES - received
            if (chunk.length > available) {
              if (available) { chunks.push(Buffer.from(chunk.subarray(0, available))); received += available }
              finish(false, 'HTTP_TOO_LARGE'); return
            }
            chunks.push(Buffer.from(chunk)); received += chunk.length
          })
          incoming.on('end', () => finish(incoming.complete && (length === null || received === length),
            incoming.complete && (length === null || received === length) ? null : 'HTTP_INCOMPLETE'))
          incoming.on('aborted', () => finish(false, 'HTTP_DISCONNECTED'))
          incoming.on('error', () => finish(false, 'HTTP_DISCONNECTED'))
          incoming.on('close', () => { if (!settled) finish(false, 'HTTP_INCOMPLETE') })
        })
        request.on('error', () => finish(false, 'HTTP_DISCONNECTED'))
        request.end(body)
      } catch { finish(false, 'HTTP_REQUEST_ERROR') }
    })
  }
}
