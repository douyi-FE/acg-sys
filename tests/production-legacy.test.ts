import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseService } from '../apps/server/src/database/database.service'
import { AiService } from '../apps/server/src/ai/ai.service'
import { AiTransport } from '../apps/server/src/ai/transport'
import { LlmProvider } from '../apps/server/src/ai/llm.provider'
import { dimensions } from '../apps/server/src/ai/quality'
import { AssetsController, ExecutionsController, TasksController } from '../apps/server/src/resources/resource.controllers'

describe('legacy writers cannot claim production tasks', () => {
  let root: string, db: DatabaseService, ai: AiService
  const user = { id: 'manager', permissions: ['tasks.manage', 'executions.manage', 'assets.manage', 'tasks.update', 'executions.create'] }
  const req = { user } as Parameters<TasksController['review']>[0]
  const snapshot = () => JSON.stringify([db.task, db.execution, db.asset, db.reviewFeedback, db.auditLog].map(table => table.findMany()))

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'production-legacy-'))
    db = new DatabaseService({ root })
    ai = new AiService(db)
    vi.spyOn(AiTransport.prototype, 'request').mockRejectedValue(new Error('unexpected remote request'))
  })
  afterEach(async () => {
    ai.onModuleDestroy()
    await db.onModuleDestroy()
    rmSync(root, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  async function reopen() {
    ai.onModuleDestroy()
    await db.onModuleDestroy()
    db = new DatabaseService({ root })
    ai = new AiService(db)
  }

  it('recovers a receipt via its persisted serviceId and respects the startup cutoff', async () => {
    db.task.create({ data: { id: 't' } })
    db.aIService.create({ data: { id: 's', kind: 'COMFYUI' } })
    const data = { taskId: 't', serviceId: 's', provider: 'COMFYUI' }
    db.execution.create({ data: { ...data, id: 'receipt-job', status: 'SUBMITTED', promptId: 'p' } })
    db.execution.create({ data: { ...data, id: 'old', status: 'RUNNING', createdAt: '2020-01-01T01:00:00+01:00' } })
    db.execution.create({ data: { ...data, id: 'new', status: 'RUNNING', createdAt: '2099-01-01T00:00:00Z' } })
    await reopen()
    const request = vi.mocked(AiTransport.prototype.request).mockResolvedValue({ p: { status: { status_str: 'error' } } })
    await ai.onModuleInit()
    await vi.waitFor(() => expect(db.execution.findUnique({ where: { id: 'receipt-job' } }).status).toBe('FAILED'))
    expect(request.mock.calls.map(([service, path]) => [service, path])).toEqual([[expect.objectContaining({ id: 's' }), '/history/p']])
    expect(db.execution.findUnique({ where: { id: 'old' } }).status).toBe('UNKNOWN_OUTCOME')
    expect(db.execution.findUnique({ where: { id: 'new' } }).status).toBe('RUNNING')
  })

  it('uses JSON timestamps for quality writeback and stale/current human review', async () => {
    db.task.create({ data: { id: 't', kind: 'video', userId: user.id, status: 'SUCCESS', script: '稿件', stages: [] } })
    db.execution.create({ data: { id: 'e', taskId: 't', status: 'SUCCESS' } })
    db.stage.create({ data: { id: 'stage', key: 'SCRIPT' } })
    db.qualityGate.create({ data: { stageId: 'stage', threshold: 80 } })
    db.aIService.create({ data: { id: 's', kind: 'OPENAI', enabled: true } })
    db.aIModel.create({ data: { id: 'm', serviceId: 's', enabled: true } })
    await reopen()
    const current = () => db.task.findUnique({ where: { id: 't' } }).updatedAt
    const before = current()
    expect(typeof before).toBe('string')
    const response = { text: '', result: { score: 90, suggestions: [],
      criteria: dimensions.SCRIPT!.map(name => ({ name, score: 90, reason: '根据稿件评分' })) } }
    const generate = vi.spyOn(LlmProvider.prototype, 'generate').mockResolvedValue(response)
    const evaluate = () => ai.evaluateStage(user, 't', { stageId: 'stage', modelId: 'm' })
    await expect(evaluate()).resolves.toMatchObject({ score: 90 })
    generate.mockImplementationOnce(async () => {
      db.task.update({ where: { id: 't' }, data: { script: '新版本' } })
      return response
    })
    await expect(evaluate()).rejects.toThrow('CONTENT_CHANGED_REEVALUATE')
    const tasks = new TasksController(db)
    const review = (updatedAt: string) => tasks.review(req, 't', { updatedAt, action: 'revise',
      feedback: { category: 'style', severity: 'minor', detail: '语气', correction: '调整语气' } })
    await expect(review(before)).rejects.toThrow('任务已变化')
    await expect(review(current())).resolves.toMatchObject({ status: 'FAILED' })
  })

  it.each(['batch', 'article', 'image'])('rejects legacy mutations for %s even with manage permissions', async productionRole => {
    await ai.onModuleInit()
    db.task.create({ data: { id: 't', kind: 'article', userId: 'owner', productionRole, status: 'REVIEWING' } })
    db.aIService.create({ data: { id: 's', kind: 'OPENAI' } })
    db.asset.create({ data: { id: 'a', taskId: 't', userId: 'owner' } })
    db.reviewFeedback.create({ data: { id: 'f', taskId: 't', userId: 'owner' } })
    const tasks = new TasksController(db), assets = new AssetsController(db), executions = new ExecutionsController(db, ai)
    const before = snapshot()
    const input = { taskId: 't', serviceId: 's' }
    for (const invoke of [
      () => tasks.update(req, 't', { title: 'overwrite' }), () => tasks.remove(req, 't'),
      ...['approve', 'reject', 'revise'].map(action => () => tasks.review(req, 't', { action, updatedAt: 'now' })),
      () => tasks.updateFeedback(req, 'f', { summary: 'overwrite', status: 'resolved' }),
      () => assets.update(req, 'a', { name: 'overwrite' }), () => assets.remove(req, 'a'),
      () => executions.create(req, input), () => ai.submit(user, input),
      () => ai.generate(user, { ...input, modelId: 'm', prompt: 'generate' }),
      () => ai.evaluateStage(user, 't', { modelId: 'm', stageId: 'stage' }),
      () => ai.saveQualityContent(user, 't', { script: 'overwrite', shots: [] }),
    ]) await expect(invoke()).rejects.toThrow('PRODUCTION_TASK_REQUIRES_V2')
    expect(snapshot()).toBe(before)
    db.execution.create({ data: { id: 'e', taskId: 't', userId: 'owner', status: 'SUBMITTED', provider: 'COMFYUI', promptId: 'receipt' } })
    const beforeCancel = snapshot()
    await expect(executions.cancel(req, 'e')).rejects.toThrow('PRODUCTION_TASK_REQUIRES_V2')
    expect(snapshot()).toBe(beforeCancel)
    expect(AiTransport.prototype.request).not.toHaveBeenCalled()
  })

  it('does not apply V2 review feedback while submitting a legacy article', async () => {
    db.task.create({ data: { id: 'legacy', userId: user.id, kind: 'article' } })
    db.task.create({ data: { id: 'v2', userId: user.id, productionRole: 'article' } })
    db.reviewFeedback.create({ data: { id: 'f', userId: user.id, kind: 'article', taskId: 'v2', summary: 'v2-only' } })
    db.aIService.create({ data: { id: 's', kind: 'OPENAI', enabled: true } })
    db.aIModel.create({ data: { id: 'm', serviceId: 's', enabled: true } })
    await ai.onModuleInit()
    const job = await ai.submit(user, { taskId: 'legacy', serviceId: 's', modelId: 'm', input: { prompt: 'draft' } }, false)
    expect(db.reviewFeedback.findUnique({ where: { id: 'f' } }).appliedCount).toBe(0)
    expect(db.execution.findUnique({ where: { id: job.id } }).input.feedback.items).toEqual([])
  })

  it('leaves persisted V2 jobs and receipts untouched across repeated startup, including stale queue entries', async () => {
    db.task.create({ data: { id: 'v2', productionRole: 'image' } })
    db.task.create({ data: { id: 'legacy', productionRole: 'legacy' } })
    db.aIService.create({ data: { id: 's', kind: 'COMFYUI' } })
    const states = ['QUEUED', 'SUBMITTING', 'RUNNING', 'RUNNING', 'SUBMITTED', 'POLLING_ERROR']
    states.forEach((status, index) => db.execution.create({ data: { id: `e${index}`, taskId: 'v2', provider: 'COMFYUI',
      serviceId: 's', status, promptId: index >= 3 ? `receipt${index}` : null, createdAt: '2020-01-01T00:00:00.000Z' } }))
    db.execution.create({ data: { id: 'old', taskId: 'legacy', status: 'SUBMITTING', promptId: null } })
    const before = JSON.stringify(db.execution.findMany({ where: { taskId: 'v2' } }))
    for (let restart = 0; restart < 2; restart++) {
      ai.onModuleDestroy()
      await db.onModuleDestroy()
      db = new DatabaseService({ root })
      ai = new AiService(db)
      const execute = vi.spyOn(ai, 'execute' as never)
      await ai.onModuleInit()
      expect(execute).not.toHaveBeenCalled()
      await ai['execute']('e0')
      await ai['execute']('e4')
      expect(JSON.stringify(db.execution.findMany({ where: { taskId: 'v2' } }))).toBe(before)
      expect(db.task.findUnique({ where: { id: 'v2' } }).revision).toBe(0)
      expect(db.execution.findUnique({ where: { id: 'old' } }).status).toBe('UNKNOWN_OUTCOME')
      expect(AiTransport.prototype.request).not.toHaveBeenCalled()
    }
  })
})
