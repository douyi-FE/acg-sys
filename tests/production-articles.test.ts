import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host'
import { Reflector } from '@nestjs/core'
import { PermissionGuard } from '../apps/server/src/auth/guards'
import { DatabaseService } from '../apps/server/src/database/database.service'
import { ProductionOrchestrator } from '../apps/server/src/production/production.orchestrator'
import { ProductionController } from '../apps/server/src/production/production.controller'

const owner = 'owner'
let root: string
let db: DatabaseService
async function fixture(source = '{{cover}}') {
  root = mkdtempSync(join(tmpdir(), 'production-articles-'))
  db = new DatabaseService({ root })
  const service = new ProductionOrchestrator(db)
  const batch = await service.createTask({ userId: owner, role: 'batch', title: 'batch' })
  const task = await service.createTask({ userId: owner, role: 'article', title: 'article', parentTaskId: batch.id })
  const article = await service.createArticle({ batchTaskId: batch.id, articleTaskId: task.id, originalMarkdown: source }, owner)
  const input = { articleId: article.id, imageId: 'image', position: 0, placeholderId: 'cover' }
  const plan = await service.createImagePlan(input, owner)
  const asset = db.asset.create({ data: { userId: owner, type: 'image', storagePath: 'archived-image' } })
  return { service, input, article, plan, asset }
}
afterEach(async () => {
  if (db) await db.onModuleDestroy()
  if (root) rmSync(root, { recursive: true, force: true })
})

it.each(['delete', 'revise'])('checks pinned assets after restart and %s', async operation => {
  const { service, article, plan, asset } = await fixture()
  const bound = await service.updateImagePlan(plan.id, plan.revision, { assetId: asset.id, assetRevision: asset.revision }, owner)
  const approved = await service.reviewImagePlan(plan.id, bound.revision, 'APPROVED', owner)
  const adopted = await service.adoptImagePlan(plan.id, approved.revision, article.revision, owner)
  const reviewed = await service.reviewArticle(article.id, adopted.revision, 'APPROVED', owner)
  await db.onModuleDestroy()
  db = new DatabaseService({ root })
  const restored = new ProductionOrchestrator(db)
  expect(restored.getArticle(article.id, owner, false)).toEqual(reviewed)
  if (operation === 'delete') db.asset.delete({ where: { id: asset.id } })
  else db.asset.update({ where: { id: asset.id }, data: { name: 'changed' } })
  const detail = restored.getArticle(article.id, owner, false)
  expect(detail).toMatchObject({ status: 'STALE', reviewStatus: 'PENDING', assemblyHash: null, reviewHistory: reviewed.reviewHistory })
  expect(restored.listArticles(owner, false)[0]).toEqual(detail)
  await expect(restored.reviewArticle(article.id, reviewed.revision, 'APPROVED', owner)).rejects.toThrow()
})

it('isolates article and plan reads and writes across users', async () => {
  const { service, article, plan, asset, input } = await fixture()
  await expect(service.createImagePlan(input, owner)).rejects.toThrow('重复')
  await expect(service.reviewImagePlan(plan.id, 0, 'APPROVED', 'outsider')).rejects.toThrow('不存在')
  await expect(service.reviewImagePlan(plan.id, 0, 'APPROVED', owner)).rejects.toThrow()
  await expect(service.updateImagePlan(plan.id, 0, { assetId: asset.id, assetRevision: 0 }, 'manager', true)).rejects.toThrow('不存在')
  await expect(service.updateImagePlan(plan.id, 0, { assetId: asset.id, assetRevision: 1 }, owner)).rejects.toThrow('版本')
  const current = service.getArticle(article.id, owner, false)
  expect(service.listArticles('outsider', false)).toEqual([])
  expect(() => service.getArticle(article.id, 'outsider', false)).toThrow('不存在')
  expect(() => service.listImagePlans(article.id, 'outsider')).toThrow('不存在')
  await expect(service.createImagePlan(input, 'outsider')).rejects.toThrow('不存在')
  await expect(service.updateArticle(article.id, article.revision, { title: 'other' }, 'outsider')).rejects.toThrow('不存在')
  await expect(service.reviewArticle(article.id, article.revision, 'APPROVED', 'outsider')).rejects.toThrow('不存在')
  await expect(service.updateImagePlan(plan.id, plan.revision, { prompt: 'other' }, 'outsider')).rejects.toThrow('不存在')
  await expect(service.adoptImagePlan(plan.id, plan.revision, article.revision, 'outsider')).rejects.toThrow('不存在')
  await expect(service.updateArticle(article.id, Number(current.revision), { reviewStatus: 'APPROVED' }, owner)).rejects.toThrow()
  await expect(service.reviewArticle(article.id, article.revision + 1, 'APPROVED', owner)).rejects.toThrow('版本')
  await expect(service.adoptImagePlan(plan.id, plan.revision, article.revision, owner)).rejects.toThrow('审核')
  expect(service.getArticle(article.id, owner, false)).toEqual(current)
  expect(service.listImagePlans(article.id, owner)[0]).toEqual(plan)
})

it('requires task update and asset read for binding and adoption', () => {
  for (const method of ['updateImagePlan', 'reviewImagePlan', 'adoptImagePlan'] as const) {
    const guard = new PermissionGuard(new Reflector())
    const permissions: string[] = []
    const context = new ExecutionContextHost([{ user: { permissions } }], ProductionController, ProductionController.prototype[method])
    permissions.push('tasks.update')
    expect(() => guard.canActivate(context)).toThrow()
    permissions.push('assets.read')
    expect(guard.canActivate(context)).toBe(true)
  }
})

it('isolates same-slot candidates and versions article reviews on replacement and source edits', async () => {
  const { service, article, plan, asset, input } = await fixture()
  const bound = await service.updateImagePlan(plan.id, 0, { assetId: asset.id, assetRevision: 0 }, owner)
  const approved = await service.reviewImagePlan(plan.id, bound.revision, 'APPROVED', owner)
  const adopted = await service.adoptImagePlan(plan.id, approved.revision, article.revision, owner)
  const approvedArticle = await service.reviewArticle(article.id, adopted.revision, 'APPROVED', owner)
  expect(approvedArticle.reviewHistory).toMatchObject([{ contentRevision: 0, assemblyHash: adopted.assemblyHash, reviewerId: owner }])
  const expectUnchanged = () => expect(service.getArticle(article.id, owner, false)).toEqual(approvedArticle)
  const candidate = await service.createImagePlan({ ...input, imageId: 'alternate' }, owner)
  expectUnchanged()
  const edited = await service.updateImagePlan(plan.id, approved.revision, { prompt: 'revised' }, owner)
  expect(edited).toMatchObject({ assetId: null, assetRevision: null, reviewStatus: 'PENDING', promptRevision: 1 })
  expectUnchanged()
  await expect(service.reviewImagePlan(plan.id, approved.revision, 'APPROVED', owner)).rejects.toThrow('版本')
  const alternative = db.asset.create({ data: { userId: owner, type: 'image', storagePath: 'alternate' } })
  const rebound = await service.updateImagePlan(candidate.id, candidate.revision, { assetId: alternative.id, assetRevision: 0 }, owner)
  expectUnchanged()
  const reviewed = await service.reviewImagePlan(candidate.id, rebound.revision, 'APPROVED', owner)
  expectUnchanged()
  await expect(service.adoptImagePlan(candidate.id, reviewed.revision, article.revision, owner)).rejects.toThrow('版本')
  const replaced = await service.adoptImagePlan(candidate.id, reviewed.revision, approvedArticle.revision, owner)
  expect(replaced.assemblyHash).not.toBe(adopted.assemblyHash)
  expect(replaced).toMatchObject({ reviewStatus: 'PENDING', adoptedAssets: [{ assetId: alternative.id }], reviewHistory: approvedArticle.reviewHistory })
  const again = await service.reviewArticle(article.id, replaced.revision, 'APPROVED', 'reviewer', true)
  expect(again.reviewHistory).toMatchObject([...approvedArticle.reviewHistory, { reviewerId: 'reviewer', assemblyHash: replaced.assemblyHash, contentRevision: 0 }])
  const updated = await service.updateArticle(article.id, again.revision, { originalMarkdown: 'edited' }, owner)
  expect(updated).toMatchObject({ contentRevision: 1, reviewStatus: 'PENDING', assemblyHash: replaced.assemblyHash, reviewHistory: again.reviewHistory, finalMarkdown: '' })
})
