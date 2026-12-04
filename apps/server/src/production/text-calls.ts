import { Controller, Get, Inject, Injectable, Param, Req } from '@nestjs/common'
import { LocModelProvider } from '../ai/locmodel.provider'
import { AiError, classify } from '../ai/transport'
import { RequirePermission, type RequestUser } from '../common/permissions'
import { DatabaseService } from '../database/database.service'
import { createHash } from 'node:crypto'

export type TextModelSnapshot = { serviceId: string; remoteModelId: string; providerName: string }
type Call = { operationId: string; taskId: string; userId: string; modelId: string; prompt: string; modelSnapshot?: TextModelSnapshot }
type Identity = Omit<Call, 'prompt'> & { requestDigest: string; promptLength: number }
type Receipt = Omit<Identity, 'requestDigest' | 'promptLength'> & Partial<Pick<Identity, 'requestDigest' | 'promptLength'>> & {
  prompt?: string // legacy rows
  providerRequestId?: string
  configSnapshot?: { provider?: string; remoteModelId?: string; baseUrl?: string }
  id: string
  status: string
  submissionStatus?: string
  remoteStatus?: string
  resultPersistenceStatus?: string
  output: { text: string } | null
  error: { code: string; operationId: string; retrySafe: boolean } | null
}
type Flight = { input: Identity; result: Promise<string> }
const flights = new WeakMap<DatabaseService, Map<string, Flight>>()
const failed = (code: string, operationId: string) =>
  Object.assign(new AiError(code, code === 'UNKNOWN_OUTCOME'), { operationId })

function summary(prompt: string) {
  return { requestDigest: createHash('sha256').update(prompt).digest('hex'), promptLength: Buffer.byteLength(prompt) }
}
function sameModel(a?: TextModelSnapshot, b?: TextModelSnapshot) {
  return a?.serviceId === b?.serviceId && a?.remoteModelId === b?.remoteModelId && a?.providerName === b?.providerName
}
function sameRequest(a: Identity, b: Receipt | Identity) {
  const digest = 'prompt' in b && typeof b.prompt === 'string' ? summary(b.prompt) : b
  return a.userId === b.userId && a.taskId === b.taskId && a.modelId === b.modelId &&
    a.requestDigest === digest.requestDigest && a.promptLength === digest.promptLength && sameModel(a.modelSnapshot, b.modelSnapshot)
}
function safeOrigin(value?: string) {
  try { return new URL(value ?? '').origin } catch { return null }
}
function validateOutput(text: string) {
  if (Buffer.byteLength(text) > 4_000_000) throw new AiError('OUTPUT_TOO_LARGE')
  // Check embedded data URIs, long unbroken blobs, and MIME-wrapped base64.
  if (/data:[^,\s]*;base64\s*,/i.test(text) ||
    /^[A-Za-z0-9+/_-]{2,}={1,2}$/.test(text.trim()) ||
    /[A-Za-z0-9+/_-]{256}/.test(text) ||
    /(?:^|\n)(?:[A-Za-z0-9+/]{64,76}\r?\n){2}[A-Za-z0-9+/=]{4,}/.test(text)) throw new AiError('BASE64_OUTPUT')
}

@Injectable()
export class ProductionTextCalls {
  private readonly active: Map<string, Flight>
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {
    this.active = flights.get(db) ?? new Map()
    flights.set(db, this.active)
  }

  async run({ operationId, taskId, userId, modelId, prompt, modelSnapshot }: Call): Promise<string> {
    if (typeof prompt !== 'string') throw new AiError('INVALID_PROMPT')
    const call: Identity = { operationId, taskId, userId, modelId, ...summary(prompt),
      ...(modelSnapshot && { modelSnapshot: { serviceId: modelSnapshot.serviceId, remoteModelId: modelSnapshot.remoteModelId, providerName: modelSnapshot.providerName } }) }
    if (![call.operationId, call.taskId, call.userId, call.modelId].every(x => typeof x === 'string' && x.trim())) {
      throw new AiError('INVALID_OPERATION')
    }
    const live = this.active.get(call.operationId)
    if (live) {
      if (!sameRequest(call, live.input)) throw new AiError('OPERATION_CONFLICT')
      return live.result
    }
    // Check durable receipts before consulting today's model configuration.
    const row = this.lookup(call.operationId)
    if (row) {
      if (!sameRequest(call, row)) throw new AiError('OPERATION_CONFLICT')
      const receipt = this.reconcile(row)
      if (receipt.status === 'SUCCESS' && receipt.output) return receipt.output.text
      throw failed(receipt.error?.code ?? 'UNKNOWN_OUTCOME', call.operationId)
    }
    const result = this.execute(call, prompt)
    this.active.set(call.operationId, { input: call, result })
    try { return await result } finally { this.active.delete(call.operationId) }
  }

  private lookup(operationId: string): Receipt | null {
    return this.db.execution.findFirst({ where: { productionText: true, operationId } })
  }

  private reconcile(row: Receipt): Receipt {
    // Upgrade old receipts when an authorized caller reads or replays them.
    if (typeof row.prompt === 'string') {
      const succeeded = row.status === 'SUCCESS'
      const unsent = row.status === 'QUEUED' || row.error?.retrySafe === true
      const snapshot = row.configSnapshot
      let invalidOutput: string | undefined
      if (row.output) {
        try { validateOutput(row.output.text) } catch (error) { invalidOutput = classify(error) }
      }
      row = this.db.execution.update({ where: { id: row.id }, data: {
        ...summary(row.prompt), prompt: null, clientRequestId: row.providerRequestId ?? null, remoteTaskId: null,
        remoteQuerySupported: false, remoteQueryStatus: 'UNSUPPORTED',
        submissionStatus: succeeded ? 'ACKNOWLEDGED' : unsent ? 'NOT_SUBMITTED' : 'UNKNOWN',
        remoteStatus: succeeded ? 'DONE' : unsent ? 'NOT_STARTED' : 'UNKNOWN',
        resultPersistenceStatus: succeeded && row.output && !invalidOutput ? 'PERSISTED' : 'NOT_PERSISTED',
        ...(invalidOutput && { status: 'FAILED', output: null,
          error: { code: invalidOutput, operationId: row.operationId, retrySafe: false } }),
        configSnapshot: snapshot ? { provider: snapshot.provider, remoteModelId: snapshot.remoteModelId,
          baseUrl: safeOrigin(snapshot.baseUrl) } : null,
      } })
    }
    if (this.active.has(row.operationId) || ['SUCCESS', 'FAILED', 'UNKNOWN_OUTCOME'].includes(row.status)) return row
    // FileStore has one writer. Without a live call the last writer stopped.
    const unsent = row.status === 'QUEUED'
    return this.db.execution.update({ where: { id: row.id }, data: {
      status: unsent ? 'FAILED' : 'UNKNOWN_OUTCOME', finishedAt: new Date(),
      submissionStatus: row.submissionStatus === 'ACKNOWLEDGED' ? 'ACKNOWLEDGED' : unsent ? 'NOT_SUBMITTED' : 'UNKNOWN',
      remoteStatus: row.remoteStatus === 'DONE' ? 'DONE' : unsent ? 'NOT_STARTED' : 'UNKNOWN',
      resultPersistenceStatus: 'NOT_PERSISTED', remoteQuerySupported: false, remoteQueryStatus: 'UNSUPPORTED',
      error: { code: unsent ? 'NOT_SENT' : 'UNKNOWN_OUTCOME', operationId: row.operationId, retrySafe: unsent },
    } })
  }

  receipt(operationId: string, userId: string) {
    const row = this.lookup(operationId)
    if (!row || row.userId !== userId) throw new AiError('NOT_FOUND')
    return this.reconcile(row)
  }

  private async execute(call: Identity, prompt: string): Promise<string> {
    const { operationId } = call
    const model = this.db.aIModel.findUnique({ where: { id: call.modelId } })
    const service = model && this.db.aIService.findUnique({ where: { id: model.serviceId } })
    const providerName = service?.name ?? service?.kind
    const { id } = this.db.execution.create({ data: {
      ...call, productionText: true, provider: service?.kind ?? null, serviceId: model?.serviceId ?? null,
      remoteModelId: model?.remoteId ?? null, status: 'QUEUED', startedAt: new Date(),
      configSnapshot: { provider: service?.kind ?? null, providerName: providerName ?? null, baseUrl: safeOrigin(service?.baseUrl),
        serviceId: model?.serviceId ?? null, remoteModelId: model?.remoteId ?? null },
      clientRequestId: null, remoteTaskId: null, remoteQuerySupported: false, remoteQueryStatus: 'UNSUPPORTED',
      submissionStatus: 'NOT_SUBMITTED', remoteStatus: 'NOT_STARTED', resultPersistenceStatus: 'NOT_PERSISTED',
      sentAt: null, finishedAt: null, output: null, error: null,
    } })
    let possiblySent = false
    let rejected = false
    let acknowledged = false
    let done = false
    let text: string
    try {
      if (!model?.enabled || !model.remoteId) throw new AiError('MODEL_MUST_BE_DISCOVERED')
      if (!service?.enabled || service.kind !== 'LOCOMODEL') throw new AiError('LOCOMODEL_SERVICE_REQUIRED')
      if (call.modelSnapshot && !sameModel(call.modelSnapshot, { serviceId: service.id, remoteModelId: model.remoteId, providerName })) {
        throw new AiError('MODEL_SNAPSHOT_MISMATCH')
      }
      const output = await new LocModelProvider().generate(service, model.remoteId, { prompt },
        new AbortController().signal, undefined, {
          beforeSend: clientRequestId => {
            // A crash between this durable write and send must never trigger a second send.
            this.db.execution.update({ where: { id }, data: {
              status: 'SUBMITTING', submissionStatus: 'SENDING', remoteStatus: 'UNKNOWN', clientRequestId, sentAt: new Date(),
            } })
            possiblySent = true
          },
          onStart: remoteTaskId => {
            acknowledged = true
            this.db.execution.update({ where: { id }, data: { status: 'RUNNING', submissionStatus: 'ACKNOWLEDGED',
              remoteStatus: 'RUNNING', ...(remoteTaskId && { remoteTaskId }) } })
          },
          onDone: remoteTaskId => {
            acknowledged = done = true
            this.db.execution.update({ where: { id }, data: { submissionStatus: 'ACKNOWLEDGED', remoteStatus: 'DONE',
              resultPersistenceStatus: 'PENDING', ...(remoteTaskId && { remoteTaskId }) } })
          },
          onProviderError: () => { rejected = true },
        })
      text = output.text || JSON.stringify(output.result)
      validateOutput(text)
    } catch (error) {
      const cause = classify(error)
      const unknown = possiblySent && !rejected && !done
      const code = unknown ? 'UNKNOWN_OUTCOME' : cause
      try {
        this.db.execution.update({ where: { id }, data: {
          status: unknown ? 'UNKNOWN_OUTCOME' : 'FAILED', finishedAt: new Date(),
          submissionStatus: rejected || acknowledged ? 'ACKNOWLEDGED' : possiblySent ? 'UNKNOWN' : 'NOT_SUBMITTED',
          remoteStatus: rejected ? 'FAILED' : done ? 'DONE' : possiblySent ? 'UNKNOWN' : 'NOT_STARTED',
          resultPersistenceStatus: 'NOT_PERSISTED',
          error: { operationId, code, cause, retrySafe: !possiblySent },
        } })
      } catch (writeError) {
        if (possiblySent) throw failed('UNKNOWN_OUTCOME', operationId)
        throw writeError
      }
      throw failed(code, operationId)
    }
    try {
      this.db.execution.update({ where: { id }, data: { status: 'SUCCESS', resultPersistenceStatus: 'PERSISTED', output: { text }, finishedAt: new Date() } })
    } catch { throw failed('UNKNOWN_OUTCOME', operationId) }
    return text
  }
}

@Controller('api/production/text-calls')
export class TextCallsController {
  constructor(@Inject(ProductionTextCalls) private readonly calls: ProductionTextCalls) {}

  @Get(':operationId')
  @RequirePermission('executions.read')
  receipt(@Req() req: { user: RequestUser }, @Param('operationId') operationId: string) {
    return this.calls.receipt(operationId, req.user.id)
  }
}
