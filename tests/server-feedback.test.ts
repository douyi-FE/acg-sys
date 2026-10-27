import 'reflect-metadata'
import { describe, expect, it, vi } from 'vitest'
import { TasksController } from '../apps/server/src/resources/resource.controllers'
import type { DatabaseService } from '../apps/server/src/database/database.service'
import type { RequestUser } from '../apps/server/src/common/permissions'
import type { Request } from 'express'

function setup() {
  const updatedAt = new Date('2026-10-22T00:00:00Z')
  const task = { id: 't', userId: 'owner', kind: 'article', seriesId: 'series', status: 'SUCCESS', approved: false, updatedAt }
  const db = {
    $queryRaw: vi.fn(),
    task: { findUnique: vi.fn(async () => task), update: vi.fn(async ({ data }: { data: object }) => ({ ...task, ...data })) },
    execution: { count: vi.fn(async ({ where }: { where: { status: unknown } }) => where.status === 'SUCCESS' ? 1 : 0) },
    asset: { findFirst: vi.fn(async () => ({ id: 'asset' })) },
    reviewFeedback: {
      create: vi.fn(async ({ data }: { data: object }) => ({ id: 'f', ...data })),
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => ({ id: 'f', userId: 'owner', summary: '原摘要', status: 'open' })),
      update: vi.fn(async ({ data }: { data: object }) => ({ id: 'f', ...data })),
    },
    auditLog: { create: vi.fn() },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
  }
  const req = (id = 'owner', permissions = ['tasks.update', 'assets.read']) => ({ user: { id, permissions } as RequestUser }) as Request & { user: RequestUser }
  const body = { action: 'reject', updatedAt: updatedAt.toISOString(), feedback: {
    category: 'accuracy', severity: 'major', detail: '日期错误', correction: '核对来源', scope: 'series',
  } }
  return { db, task, req, body, controller: new TasksController(db as unknown as DatabaseService) }
}
describe('real review feedback authorization and transitions', () => {
  it('video approval uses a persisted successful asset without requiring a final AI score; rejection needs no asset', async () => {
    const s = setup()
    s.task.kind = 'video'
    await s.controller.review(s.req(), 't', { action: 'approve', updatedAt: s.body.updatedAt })
    expect(s.db.asset.findFirst).toHaveBeenCalledWith({ where: expect.objectContaining({
      taskId: 't', type: 'video', storagePath: { not: null }, execution: { status: 'SUCCESS' },
    }) })
    expect(s.db.reviewFeedback.create).not.toHaveBeenCalled()
    expect(s.db.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ action: 'tasks.review.approve' }) })
    s.db.asset.findFirst.mockClear()
    await s.controller.review(s.req('owner', ['tasks.update']), 't', s.body)
    expect(s.db.asset.findFirst).not.toHaveBeenCalled()
    expect(s.db.reviewFeedback.create).toHaveBeenCalled()
  })
  it.each([undefined, 'series', 'kind'])('defaults to the task series and honors explicit scope %s', async scope => {
    const s = setup()
    await s.controller.review(s.req(), 't', { ...s.body, feedback: { ...s.body.feedback, scope } })
    expect(s.db.reviewFeedback.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      kind: 'article', seriesId: scope === 'kind' ? null : 'series',
    }) })
  })
  it('declares server permissions and refuses cross-owner review and edits', async () => {
    const s = setup()
    expect(Reflect.getMetadata('permissions', TasksController.prototype.review)).toEqual(['tasks.update'])
    expect(Reflect.getMetadata('permissions', TasksController.prototype.updateFeedback)).toEqual(['tasks.update'])
    expect(Reflect.getMetadata('permissions', TasksController.prototype.feedback)).toEqual(['tasks.read'])
    await expect(s.controller.review(s.req('other'), 't', s.body)).rejects.toThrow()
    await expect(s.controller.updateFeedback(s.req('other'), 'f', { summary: '改写', status: 'archived' })).rejects.toThrow()
    expect(s.db.reviewFeedback.create).not.toHaveBeenCalled()
    expect(s.db.reviewFeedback.update).not.toHaveBeenCalled()
    await s.controller.feedback(s.req())
    expect(s.db.reviewFeedback.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: 'owner' } }))
  })
  it('requires reasons and current version, saves owner-scoped feedback, and audits summary changes', async () => {
    const s = setup()
    await expect(s.controller.review(s.req(), 't', { ...s.body, feedback: undefined })).rejects.toThrow()
    await expect(s.controller.review(s.req(), 't', { ...s.body, updatedAt: 'stale' })).rejects.toThrow()
    expect(s.db.task.update).not.toHaveBeenCalled()
    const result = await s.controller.review(s.req(), 't', s.body)
    expect(result).toMatchObject({ approved: false, status: 'FAILED' })
    expect(s.db.reviewFeedback.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      userId: 'owner', reviewerId: 'owner', taskId: 't', kind: 'article', seriesId: 'series', detail: '日期错误',
    }) })
    await s.controller.updateFeedback(s.req(), 'f', { summary: '新摘要', status: 'resolved' })
    expect(s.db.auditLog.create).toHaveBeenLastCalledWith({ data: expect.objectContaining({
      action: 'feedback.update', metadata: { before: { summary: '原摘要', status: 'open' }, after: { summary: '新摘要', status: 'resolved' } },
    }) })
  })
  it('approves persisted outputs only after generation completes and rejects duplicate review', async () => {
    const s = setup()
    s.task.status = 'RUNNING'
    await expect(s.controller.review(s.req(), 't', { ...s.body, action: 'approve' })).rejects.toThrow()
    s.task.status = 'SUCCESS'
    await expect(s.controller.review(s.req('owner', ['tasks.update']), 't', { ...s.body, action: 'approve' })).rejects.toThrow('资产')
    expect(await s.controller.review(s.req(), 't', { ...s.body, action: 'approve' })).toMatchObject({ approved: true })
    expect(s.db.reviewFeedback.create).not.toHaveBeenCalled()
    s.task.approved = true
    await expect(s.controller.review(s.req(), 't', s.body)).rejects.toThrow()
  })
})
