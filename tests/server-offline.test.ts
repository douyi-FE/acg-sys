import 'reflect-metadata'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DatabaseService } from '../apps/server/src/database/database.service'
import { AiService } from '../apps/server/src/ai/ai.service'
import { HealthController } from '../apps/server/src/workspace/workspace.controller'
import type { Response } from 'express'
import { AuthGuard } from '../apps/server/src/auth/guards'
import type { Reflector } from '@nestjs/core'
import type { JwtService } from '@nestjs/jwt'

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs() })

describe('file-backed runtime boundaries', () => {
  it('production auth ignores frontend bypass headers and mock environment', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('VITE_API_MODE', 'mock')
    const guard = new AuthGuard({ getAllAndOverride: () => false } as unknown as Reflector,
      {} as DatabaseService, {} as JwtService)
    const context = { getHandler: () => ({}), getClass: () => ({}),
      switchToHttp: () => ({ getRequest: () => ({ headers: { 'x-dev-mode': 'mock', 'x-auth-bypass': 'true' } }) }) }
    await expect(guard.canActivate(context as never)).rejects.toThrow()
  })

  it('file store is always ready and health endpoint reports the app as available', async () => {
    vi.stubEnv('JWT_ACCESS_SECRET', 'a'.repeat(32))
    const db = new DatabaseService()
    await db.onModuleInit()
    expect(db.ready).toBe(true)
    expect(await db.check()).toBe(true)
    const status = vi.fn()
    const health = new HealthController(db)
    expect(await health.health({ status } as unknown as Response)).toMatchObject({ database: 'up', backend: 'up' })
    expect(status).toHaveBeenCalledWith(200)
    await db.onModuleDestroy()
  })

  it('does not recover while the store is unavailable; retries recovery and never reclassifies new jobs', async () => {
    vi.useFakeTimers()
    const updateMany = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ count: 0 })
    const findMany = vi.fn().mockResolvedValue([])
    const db = { ready: false, execution: { updateMany, findMany } }
    const service = new AiService(db as unknown as DatabaseService)
    await service.onModuleInit()
    expect(updateMany).not.toHaveBeenCalled()
    db.ready = true
    await vi.advanceTimersByTimeAsync(250)
    expect(updateMany).toHaveBeenCalledTimes(1)
    await expect(service.submit({ id: 'u' }, { serviceId: 's' })).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(5000)
    expect(updateMany).toHaveBeenCalledTimes(2)
    expect(updateMany.mock.calls[1]![0].where.createdAt.lte).toBeInstanceOf(Date)
    await vi.advanceTimersByTimeAsync(10000)
    expect(updateMany).toHaveBeenCalledTimes(2)
    service.onModuleDestroy()
    expect(vi.getTimerCount()).toBe(0)
  })
})