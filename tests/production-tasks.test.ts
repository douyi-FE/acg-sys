import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { PATH_METADATA } from '@nestjs/common/constants'
import { DatabaseService } from '../apps/server/src/database/database.service'
import { ProductionController } from '../apps/server/src/production/production.controller'
import { ProductionOrchestrator } from '../apps/server/src/production/production.orchestrator'

let root: string
let db: DatabaseService
let service: ProductionOrchestrator
let api: ProductionController
const owner = 'owner'
const request = (id: string) => ({ user: { id } }) as Parameters<ProductionController['createTask']>[0]
const create = (role: 'batch' | 'article' | 'image', parentTaskId?: string) =>
  api.createTask(request(owner), { role, title: role, parentTaskId })
const row = (id: string) => db.task.findUnique({ where: { id } })

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'production-tasks-'))
  db = new DatabaseService({ root })
  service = new ProductionOrchestrator(db)
  api = new ProductionController(service)
})

afterEach(async () => {
  await db.onModuleDestroy()
  rmSync(root, { recursive: true, force: true })
})

it('exposes no raw status route and accepts only owner-scoped, revisioned retries', async () => {
  const proto = ProductionController.prototype
  const routes = Object.values(Object.getOwnPropertyDescriptors(proto))
    .filter(d => typeof d.value === 'function').map(d => Reflect.getMetadata(PATH_METADATA, d.value))
  expect(routes).toContain('tasks/:id/retry')
  expect(routes).not.toContain('tasks/:id/status')
  const batch = await create('batch')
  const leaf = await create('article', batch.id)
  const failed = await service.updateStatus(leaf.id, 0, 'FAILED')
  for (const revision of [undefined, null, '1', 1.5, -1, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => api.retryTask(request(owner), leaf.id, { revision })).toThrow(/revision/)
  }
  expect(() => api.retryTask(request(owner), leaf.id, { revision: 1, status: 'SUCCESS' })).toThrow()
  await expect(api.retryTask(request('other'), leaf.id, { revision: failed.revision })).rejects.toThrow(/不存在/)
  const retry = () => api.retryTask(request(owner), leaf.id, { revision: failed.revision })
  const results = await Promise.allSettled([retry(), retry()])
  expect(results.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected'])
  expect(row(leaf.id)).toMatchObject({ status: 'QUEUED', retries: 1, revision: 2 })
})

it('validates ownership, roles, root identity and derived parent state', async () => {
  const batch = await create('batch')
  await expect(create('article')).rejects.toThrow()
  await expect(create('image', batch.id)).rejects.toThrow()
  await expect(api.createTask(request('other'), { role: 'article', title: 'other', parentTaskId: batch.id })).rejects.toThrow(/不存在/)
  expect(() => api.createTask(request(owner), { role: 'article', title: 'bad', rootTaskId: batch.id })).toThrow()
  const article = await create('article', batch.id)
  await expect(service.updateStatus(batch.id, row(batch.id).revision, 'FAILED')).rejects.toThrow(/叶子/)
  db.task.update({ where: { id: article.id }, data: { rootTaskId: article.id } })
  await expect(create('image', article.id)).rejects.toThrow(/根任务/)
  expect(db.task.count({})).toBe(2)
})

it('reopens completed ancestors on insertion and isolates sibling results during retry and reconciliation', async () => {
  const batch = await create('batch')
  const article = await create('article', batch.id)
  const first = await create('image', article.id)
  await service.updateStatus(first.id, 0, 'RUNNING')
  const success = await service.updateStatus(first.id, 1, 'SUCCESS')
  expect(row(batch.id).status).toBe('SUCCESS')
  const second = await create('image', article.id)
  for (const id of [batch.id, article.id]) {
    expect(row(id)).toMatchObject({ status: 'RUNNING', childCounts: { SUCCESS: 1, QUEUED: 1 } })
  }
  const unknown = await service.updateStatus(second.id, 0, 'UNKNOWN_OUTCOME', { retrySafe: true })
  expect(unknown.error.retrySafe).toBe(false)
  expect(row(batch.id).status).toBe('UNKNOWN_OUTCOME')
  await expect(api.retryTask(request(owner), second.id, { revision: unknown.revision })).rejects.toThrow()
  await expect(service.updateStatus(second.id, unknown.revision, 'RUNNING')).rejects.toThrow()
  const failed = await service.updateStatus(second.id, unknown.revision, 'FAILED')
  expect(row(batch.id)).toMatchObject({ status: 'FAILED', childCounts: { FAILED: 1, SUCCESS: 1 } })
  await api.retryTask(request(owner), second.id, { revision: failed.revision })
  expect(row(batch.id)).toMatchObject({ status: 'RUNNING', childCounts: { QUEUED: 1, SUCCESS: 1 } })
  expect(row(first.id)).toEqual(success)
})

it('rolls back both the leaf and its immediate parent when the root summary fails validation', async () => {
  const batch = await create('batch')
  const article = await create('article', batch.id)
  const leaf = await create('image', article.id)
  const sibling = await create('article', batch.id)
  db.task.update({ where: { id: sibling.id }, data: { userId: 'other' } })
  const ids = [leaf.id, article.id, batch.id, sibling.id]
  const before = ids.map(row)
  await expect(service.updateStatus(leaf.id, 0, 'RUNNING')).rejects.toThrow(/子任务/)
  expect(ids.map(row)).toEqual(before)
})

it('preserves mixed results for three articles and blocks unknown retries across restart', async () => {
  const batch = await create('batch')
  const [done, failed, active] = await Promise.all([1, 2, 3].map(() => create('article', batch.id)))
  await service.updateStatus(done.id, 0, 'RUNNING')
  await service.updateStatus(done.id, 1, 'SUCCESS')
  await service.updateStatus(failed.id, 0, 'FAILED')
  await service.updateStatus(active.id, 0, 'RUNNING')
  expect(row(batch.id)).toMatchObject({ status: 'RUNNING', childCounts: { SUCCESS: 1, FAILED: 1, RUNNING: 1 } })
  await service.updateStatus(active.id, 1, 'UNKNOWN_OUTCOME')
  await db.onModuleDestroy()
  db = new DatabaseService({ root })
  service = new ProductionOrchestrator(db)
  expect(row(batch.id)).toMatchObject({ status: 'UNKNOWN_OUTCOME', childCounts: { SUCCESS: 1, FAILED: 1, UNKNOWN_OUTCOME: 1 } })
  expect(row(active.id).error.retrySafe).toBe(false)
  await expect(service.retryTask(active.id, 2, owner)).rejects.toThrow()
})
