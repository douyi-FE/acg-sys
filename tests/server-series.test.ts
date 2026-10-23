import 'reflect-metadata'
import { describe, expect, it, vi } from 'vitest'
import { TasksController } from '../apps/server/src/resources/resource.controllers'
import { SeriesController } from '../apps/server/src/resources/series'
import { WorkspaceController } from '../apps/server/src/workspace/workspace.controller'
import { taskProjection } from '../apps/server/src/common/projections'
import type { DatabaseService } from '../apps/server/src/database/database.service'
import type { RequestUser } from '../apps/server/src/common/permissions'
import type { Request } from 'express'

describe('series owner boundaries', () => {
  function setup() {
    const row = { id: 'series', userId: 'owner', name: '明史', description: '明朝历史', style: '严谨' }
    const db = {
      contentSeries: {
        create: vi.fn(async ({ data }: { data: object }) => ({ id: 'new-series', ...data })),
        findFirst: vi.fn(async ({ where }: { where: { id: string; userId: string } }) => where.id === row.id && where.userId === row.userId ? row : null),
        update: vi.fn(async () => row),
        findMany: vi.fn(async () => [row]),
      },
      task: { create: vi.fn(async ({ data }: { data: unknown }) => ({ id: 'task', ...data as object })) },
      auditLog: { create: vi.fn() },
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
    }
    const service = db as unknown as DatabaseService
    const req = (id: string) => ({ user: { id, permissions: ['tasks.manage'] } as RequestUser }) as Request & { user: RequestUser }
    return { db, tasks: new TasksController(service), series: new SeriesController(service), req }
  }
  it('validates image fields before writes and supports create, omission and clearing', async () => {
    const { db, series, req } = setup()
    const fields = { name: '体育', description: '篮球', style: '专业' }
    for (const value of ['javascript:alert(1)', 'data:image/png;base64,AAAA', '//example.com/a', 'file:///a', 'https://user:pass@example.com/a', 'https://example.com/\na', 42, {}, 'https://example.com/' + 'a'.repeat(2048)]) {
      for (const key of ['coverUrl', 'avatarUrl']) {
        expect(() => series.create(req('owner'), { ...fields, [key]: value })).toThrow('HTTP(S)')
        expect(() => series.update(req('owner'), 'series', { ...fields, [key]: value })).toThrow('HTTP(S)')
      }
    }
    expect(db.contentSeries.create).not.toHaveBeenCalled()
    expect(db.contentSeries.update).not.toHaveBeenCalled()
    const images = { coverUrl: 'https://example.com/cover.png', avatarUrl: 'http://example.com/avatar.png' }
    expect(await series.create(req('owner'), { ...fields, ...images })).toMatchObject(images)
    await series.update(req('owner'), 'series', fields)
    expect(db.contentSeries.update).toHaveBeenLastCalledWith({ where: { id: 'series' }, data: fields })
    await series.update(req('owner'), 'series', { ...fields, coverUrl: '', avatarUrl: null })
    expect(db.contentSeries.update).toHaveBeenLastCalledWith({ where: { id: 'series' }, data: { ...fields, coverUrl: null, avatarUrl: null } })
  })
  it('creates an owner association with server context; manage does not grant cross-owner association or edit', async () => {
    const { db, tasks, series, req } = setup()
    await tasks.create(req('owner'), { title: '朱元璋', seriesId: 'series' })
    expect(db.task.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      userId: 'owner', seriesId: 'series', request: { seriesContext: '系列：明史\n主题背景：明朝历史\n统一风格：严谨' },
    }) }))
    await expect(tasks.create(req('other'), { title: 'test', seriesId: 'series' })).rejects.toThrow('系列不存在')
    await expect(series.update(req('other'), 'series', { name: 'x', description: 'x', style: 'x' })).rejects.toThrow('系列不存在')
    expect(db.task.create).toHaveBeenCalledTimes(1)
    expect(db.contentSeries.update).not.toHaveBeenCalled()
  })
  it('rejects malformed IDs and request-level forgery; scopes series listing to current owner', async () => {
    const { db, tasks, series, req } = setup()
    for (const seriesId of ['', null, 42, {}, 'missing'])
      await expect(tasks.create(req('owner'), { title: 'test', seriesId })).rejects.toThrow()
    await expect(tasks.create(req('owner'), { title: 'test', request: { seriesId: 'series', seriesContext: 'forged' } })).rejects.toThrow()
    expect(db.task.create).not.toHaveBeenCalled()
    await series.list(req('owner'))
    expect(db.contentSeries.findMany).toHaveBeenCalledWith({ where: { userId: 'owner' }, orderBy: { updatedAt: 'desc' } })
  })
  it('projects only owner series into workspace and hides association/context on public tasks', async () => {
    const row = { id: 'mine', userId: 'owner', coverUrl: 'https://example.com/cover.png', avatarUrl: null }
    const contentSeries = { findMany: vi.fn(async () => [row]) }
    const db = {
      contentSeries,
      reviewFeedback: { findMany: vi.fn(async () => []) },
      task: { findMany: vi.fn(async () => []) },
    } as unknown as DatabaseService
    const workspace = new WorkspaceController(db)
    const user = { id: 'owner', permissions: ['tasks.read'] } as RequestUser
    const result = await workspace.get({ user } as Request & { user: RequestUser })
    expect(result.series).toEqual([row])
    expect(contentSeries.findMany).toHaveBeenCalledWith({ where: { userId: 'owner' }, orderBy: { updatedAt: 'desc' } })
    const publicTask = taskProjection({ ...user, id: 'other' }, {
      id: 't', userId: 'owner', isPublic: true, seriesId: 'private-series', request: { seriesContext: 'private context' },
    } as never)
    expect(publicTask.seriesId).toBeNull()
    expect(publicTask.request).toEqual({})
    contentSeries.findMany.mockClear()
    expect((await workspace.get({ user: { ...user, id: '' } } as Request & { user: RequestUser })).series).toEqual([])
    expect(contentSeries.findMany).not.toHaveBeenCalled()
  })
})
