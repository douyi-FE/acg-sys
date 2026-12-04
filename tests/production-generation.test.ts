import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Module } from '@nestjs/common'
import { NestFactory, Reflector } from '@nestjs/core'
import supertest from 'supertest'
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host'
import { PermissionGuard } from '../apps/server/src/auth/guards'
import { DatabaseService } from '../apps/server/src/database/database.service'
import { ProductionOrchestrator } from '../apps/server/src/production/production.orchestrator'
import { ProductionTextCalls } from '../apps/server/src/production/text-calls'
import { ArticleProduction, ArticleProductionController } from '../apps/server/src/production/article-production'
import { LocModelProvider } from '../apps/server/src/ai/locmodel.provider'

const owner = 'owner'
const request = { selectionId: 's' }
const single = { ...request, angles: ['单篇'] }
const markdown = '# 冻结选题\n正文\n{{cover}}'
const plan = { placeholderId: 'cover', role: 'cover', prompt: '街景' }
const imageConfig = { modelName: 'local-image', providerName: 'ComfyUI', width: 768, height: 512 }
const modelSnapshot = { serviceId: 'local', providerName: '本地文本', remoteModelId: 'text' }
let db: DatabaseService
let root: string
let service: ArticleProduction

function open() {
  db = new DatabaseService({ root })
  service = new ArticleProduction(db, new ProductionOrchestrator(db), new ProductionTextCalls(db))
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'article-generation-'))
  open()
  db.hotspotDataset.create({ data: { id: 'd', items: [{ title: '源材料' }] } })
  db.topicSelection.create({ data: { id: 's', userId: owner, status: 'CONFIRMED', modelId: 'm',
    confirmedTopic: '冻结选题', categorySnapshot: { name: '社会' }, datasetId: 'd' } })
  db.aIService.create({ data: { id: 'local', name: '本地文本', kind: 'LOCOMODEL', baseUrl: 'ws://localhost:8090', enabled: true } })
  db.aIModel.create({ data: { id: 'm', serviceId: 'local', remoteId: 'text', enabled: true } })
})
afterEach(async () => {
  vi.restoreAllMocks()
  await db.onModuleDestroy()
  rmSync(root, { recursive: true, force: true })
})

function provider(onPlan = () => JSON.stringify([plan]), onBody: (prompt: string) => string = () => markdown) {
  return vi.spyOn(LocModelProvider.prototype, 'generate').mockImplementation(async (_, __, input, ___, ____, lifecycle) => {
    lifecycle?.beforeSend?.('request')
    const { prompt } = input as { prompt: string }
    const text = prompt.startsWith('为下文') ? onPlan() : onBody(prompt)
    lifecycle?.onDone?.()
    return { text, result: {} }
  })
}

it('concurrent batch requests create one tree, call each angle independently and retry only its failed plan', async () => {
  let count = 0
  const calls = vi.spyOn(ProductionTextCalls.prototype, 'run')
  const remote = provider(() => ++count === 1 ? 'invalid' : JSON.stringify([plan]),
    prompt => markdown.replace('正文', `根据资料分析${/从「(.+?)」/.exec(prompt)?.[1]}`))
  const [first, second] = await Promise.all([service.generate(owner, request), service.generate(owner, request)])
  expect(first.batch.id).toBe(second.batch.id)
  expect(first.batch.request).toMatchObject({ articleCount: 3, imageConfig: null, modelSnapshot })
  expect(db.task.count()).toBe(4)
  expect(new Set(first.tasks.map((t: { title: string }) => t.title)).size).toBe(3)
  expect(remote).toHaveBeenCalledTimes(6)
  const failed = db.task.findFirstOrThrow({ where: { productionRole: 'article', status: 'FAILED' } })
  const article = db.article.findFirstOrThrow({ where: { articleTaskId: failed.id } })
  expect(article).toMatchObject({ selectionId: 's', confirmedTopic: '冻结选题', angle: failed.title,
    originalMarkdown: expect.stringContaining(failed.title), finalMarkdown: '', generationStage: 'plan' })
  expect(db.imagePlan.findFirstOrThrow()).toMatchObject({ modelName: null, providerName: null, width: null, height: null, aspectRatio: null })
  expect(db.imagePlan.count()).toBe(2)
  const savedBody = article.originalMarkdown
  await db.onModuleDestroy()
  open()
  expect(db.article.findUniqueOrThrow({ where: { id: article.id } })).toMatchObject({
    originalMarkdown: savedBody, generationStage: 'plan', contentRevision: 1,
  })
  db.topicSelection.update({ where: { id: 's' }, data: { modelId: 'changed', confirmedTopic: 'changed' } })
  await expect(service.resume('outsider', failed.id)).rejects.toThrow('不存在')
  await service.generate(owner, request)
  await Promise.all([service.resume(owner, failed.id), service.resume(owner, failed.id)])
  expect(remote).toHaveBeenCalledTimes(7)
  for (const [input] of calls.mock.calls) expect(input.modelSnapshot).toEqual(modelSnapshot)
  expect(db.execution.findMany().every((row: { modelId: string }) => row.modelId === 'm')).toBe(true)
  expect(db.article.findUnique({ where: { id: article.id } })).toMatchObject({ originalMarkdown: savedBody, contentRevision: 1, generationStage: 'done' })
  expect(db.imagePlan.count()).toBe(3)
  expect(db.task.findUnique({ where: { id: first.batch.id } }).status).toBe('SUCCESS')
}, 30_000)

it.each(['SUCCESS', 'SUBMITTING'])('recovers a running article from a durable %s receipt after restart', async status => {
  const remote = provider()
  const { tasks: [task] } = await service.generate(owner, single)
  // Restore the exact crash window between remote receipt and body commit.
  const article = db.article.findFirstOrThrow()
  db.article.update({ where: { id: article.id }, data: { generationStage: 'body', originalMarkdown: '', contentRevision: 0 } })
  db.imagePlan.deleteMany()
  db.execution.deleteMany({ where: { operationId: { contains: ':plan:' } } })
  db.execution.update({ where: { id: db.execution.findFirstOrThrow().id }, data: { status } })
  db.task.update({ where: { id: task.id }, data: { status: 'RUNNING' } })
  await db.onModuleDestroy()
  open()
  remote.mockClear()
  expect(service.onApplicationBootstrap()).toBeUndefined()
  await vi.waitFor(() => expect(db.task.findUnique({ where: { id: task.id } }).status)
    .toBe(status === 'SUCCESS' ? 'SUCCESS' : 'UNKNOWN_OUTCOME'), { timeout: 25000 })
  if (status === 'SUCCESS') {
    expect(remote).toHaveBeenCalledTimes(1)
    expect(db.article.findFirstOrThrow().originalMarkdown).toBe(markdown)
    expect(db.imagePlan.count()).toBe(1)
  } else {
    await expect(service.resume(owner, task.id)).rejects.toThrow('对账')
    expect(remote).not.toHaveBeenCalled()
    expect(db.task.findUnique({ where: { id: task.id } }).status).toBe('UNKNOWN_OUTCOME')
  }
}, 30_000)

it.each([
  { role: 'unknown' }, { prompt: '  ' }, { modelName: '' }, { config: { width: -1, height: 512 } },
  { placeholderId: 'outside' }, { prompt: 'data:image/png;base64,AAAA' },
])('rejects an invalid image plan without losing the draft: %j', async invalid => {
  provider(() => JSON.stringify([{ ...plan, ...invalid }]))
  const result = await service.generate(owner, single)
  expect(result.tasks[0].status).toBe('FAILED')
  expect(db.imagePlan.count()).toBe(0)
  expect(db.article.findFirstOrThrow().originalMarkdown).toBe(markdown)
})

it.each([`${markdown}\n{{cover}}`, '无标题\n{{cover}}', '# 标题\n{{cover}}',
  `${markdown}\n![虚构图片](https://example.org/image)`, `${markdown}\n<img src="x">`, `${markdown}\n${'字'.repeat(3000)}`])(
  'rejects invalid markdown before planning (case %#)', async source => {
  const remote = provider(undefined, () => source)
  expect((await service.generate(owner, single)).tasks[0].status).toBe('FAILED')
  expect(remote).toHaveBeenCalledTimes(1)
  expect(db.article.findFirstOrThrow().originalMarkdown).toBe('')
})

it('pins user image settings and derives placement and reduced ratio from the source', async () => {
  const source = '# 标题\n引言。\n{{cover}}\n更多证据。\n{{detail}}'
  provider(() => JSON.stringify([{ ...plan, placeholderId: 'detail' }, plan]), () => source)
  const input = { ...request, articleCount: 1, imageConfig }
  const { batch, tasks } = await service.generate(owner, input)
  expect(tasks).toHaveLength(1)
  expect(batch.request).toMatchObject({ articleCount: 1, modelSnapshot, imageConfig })
  expect(db.imagePlan.findMany({ orderBy: { position: 'asc' } })).toMatchObject(['cover', 'detail'].map((id, position) =>
    ({ ...imageConfig, aspectRatio: '3:2', position, placeholderId: id, sourceOffset: source.indexOf(`{{${id}}}`) })))
  await expect(service.generate(owner, { ...input, imageConfig: { ...imageConfig, width: 512 } })).rejects.toThrow('配置冲突')
})

it('rejects invalid counts, equivalent angles, image settings and a disabled text service before creating tasks', async () => {
  for (const invalid of [{ articleCount: 0 }, { articleCount: 1.5 }, { articleCount: 2, angles: ['一'] },
    { angles: ['AI 产业', 'ＡＩ产业！'] }, { imageConfig: { ...imageConfig, modelName: ' ' } },
    { imageConfig: { ...imageConfig, height: 0 } }]) {
    await expect(service.generate(owner, { ...request, ...invalid })).rejects.toThrow()
  }
  db.aIService.update({ where: { id: 'local' }, data: { enabled: false } })
  await expect(service.generate(owner, request)).rejects.toThrow('不可用')
  expect(db.task.count()).toBe(0)
  expect(db.execution.count()).toBe(0)
})

it('serializes the duplicate body check even with different headings', async () => {
  const remote = provider(() => JSON.stringify([plan]), prompt => `# ${prompt.slice(0, 7)}\n正文一样。\n{{cover}}`)
  const { tasks } = await service.generate(owner, { ...request, articleCount: 2 })
  expect(tasks.map((t: {status: string}) => t.status).sort()).toEqual(['FAILED', 'SUCCESS'])
  expect(db.imagePlan.count()).toBe(1)
  expect(remote).toHaveBeenCalledTimes(3)
}, 30_000)

it('blocks a changed remote model before sending a plan retry', async () => {
  const remote = provider(() => 'invalid')
  const { tasks: [task] } = await service.generate(owner, single)
  expect(task.status).toBe('FAILED')
  db.aIModel.update({ where: { id: 'm' }, data: { remoteId: 'different' } })
  expect((await service.resume(owner, task.id)).status).toBe('FAILED')
  expect(remote).toHaveBeenCalledTimes(2)
  expect(db.article.findFirstOrThrow()).toMatchObject({ originalMarkdown: markdown, generationStage: 'plan' })
  expect(db.execution.findFirstOrThrow({ where: { operationId: `${task.id}:plan:1:1` } })).toMatchObject({
    modelSnapshot, error: { code: 'MODEL_SNAPSHOT_MISMATCH' },
  })
}, 30_000)

it('rejects unconfirmed and foreign selections and rolls back a partial batch', async () => {
  await expect(service.generate('outsider', request)).rejects.toThrow('不存在')
  db.topicSelection.update({ where: { id: 's' }, data: { status: 'DRAFT' } })
  await expect(service.generate(owner, request)).rejects.toThrow('确认')
  db.topicSelection.update({ where: { id: 's' }, data: { status: 'CONFIRMED' } })
  vi.spyOn(ProductionOrchestrator.prototype, 'createArticle').mockRejectedValueOnce(new Error('interrupt'))
  await expect(service.generate(owner, request)).rejects.toThrow('interrupt')
  expect(db.task.count()).toBe(0)
  expect(db.article.count()).toBe(0)
  expect(db.execution.count()).toBe(0)
})

it.each([['generate', 'tasks.create'], ['resume', 'tasks.update']] as const)('protects the %s endpoint', (method, taskPermission) => {
  const guard = new PermissionGuard(new Reflector())
  const permissions = [taskPermission] as string[]
  const ctx = new ExecutionContextHost([{ user: { permissions } }], ArticleProductionController, ArticleProductionController.prototype[method])
  expect(() => guard.canActivate(ctx)).toThrow()
  permissions.push('executions.create')
  expect(guard.canActivate(ctx)).toBe(true)
})

it('serves both HTTP routes and resumes a single queued legacy retry', async () => {
  let broken = true
  const remote = provider(() => broken ? 'invalid' : JSON.stringify([plan]))
  @Module({ controllers: [ArticleProductionController], providers: [{ provide: ArticleProduction, useValue: service }] })
  class TestModule {}
  const app = await NestFactory.create(TestModule, { logger: false })
  const permissions = ['tasks.create', 'tasks.update']
  app.use((req: { user?: unknown }, _: unknown, next: () => void) => { req.user = { id: owner, permissions }; next() })
  app.useGlobalGuards(new PermissionGuard(new Reflector()))
  try {
    await app.init()
    const http = supertest(app.getHttpServer())
    await http.post('/api/production/article-batches').send(single).expect(403)
    permissions.push('executions.create')
    const result = await http.post('/api/production/article-batches').send(single).expect(201)
    const [task] = result.body.tasks
    expect(task.status).toBe('FAILED')
    await new ProductionOrchestrator(db).retryTask(task.id, task.revision, owner)
    broken = false
    const resumed = await http.post(`/api/production/tasks/${task.id}/resume`).expect(201)
    expect(resumed.body.status).toBe('SUCCESS')
    expect(remote).toHaveBeenCalledTimes(3)
  } finally { await app.close() }
}, 30_000)
