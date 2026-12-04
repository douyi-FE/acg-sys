import 'reflect-metadata'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AiError } from '../apps/server/src/ai/transport'
import { FactoryConnections } from '../apps/server/src/automation/connections'
import { DatabaseService } from '../apps/server/src/database/database.service'
import { ProductionTextCalls } from '../apps/server/src/production/text-calls'
import { TopicsController } from '../apps/server/src/production/topics.controller'
import { TopicsService, inTopicWindow } from '../apps/server/src/production/topics.service'

const now = Date.parse('2026-03-03T00:00:00Z')
const iso = (hours: number) => new Date(now + hours * 3600000).toISOString()
let db: DatabaseService, root: string, service: TopicsService, calls: ProductionTextCalls
const source = { id: 'feed', name: '授权来源', baseUrl: 'https://feed.example', path: '/items', credentialRef: 'ref' }
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  root = mkdtempSync(join(tmpdir(), 'production-topics-'))
  db = new DatabaseService({ root })
  calls = new ProductionTextCalls(db)
  service = new TopicsService(db, calls)
  db.contentSeries.create({ data: { id: 'science', name: '科学', description: '科研动态', userId: 'alice' } })
  db.factoryAutomation.create({ data: { userId: 'alice', config: { engine: 'http', sources: [source] } } })
  vi.stubEnv('FACTORY_ALLOWED_HOSTS', 'feed.example')
  vi.stubEnv('FACTORY_CREDENTIALS_JSON', JSON.stringify({ alice: { ref: { ...source, token: 'test-token' } } }))
})
afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await db.onModuleDestroy()
  rmSync(root, { recursive: true, force: true })
})

function feed() {
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ items:
    [iso(-1), iso(-72), iso(-73), iso(1), 'unknown', undefined].map((publishedAt, i) => ({
      title: `热点${i}`, summary: '来源报道', url: `https://news.example/${i}`, publishedAt, ...(i === 1 && { heat: 0 }),
    })) })))
  vi.stubGlobal('fetch', fetcher)
  return fetcher
}

async function setupSelection() {
  feed()
  const dataset = await service.collect('alice', 'science')
  const selection = await service.prepare('alice', dataset.id, 'm')
  const candidate = { title: '科学进展', angle: '背景', coreViewpoint: '讨论实验边界', targetReaders: '科研读者',
    hotspotRelevance: '榜单中的研究', feasibility: '可分析研究设计', verificationRisks: '样本数待核实',
    differentiation: '关注对照组', evidenceIds: [dataset.items[1].id] }
  const output = JSON.stringify({ candidates: [candidate] })
  return { id: selection.id, candidate, output }
}

it('以发布时间计算闭区间，拒绝不完整、非法和本地时间', () => {
  for (const input of [iso(-72), iso(0), '2026-03-03T08:00:00+08:00']) expect(inTopicWindow(input, now)).toBe(true)
  for (const input of [new Date(now - 72 * 3600000 - 1).toISOString(), new Date(now + 1).toISOString(),
    '2026-02-30T00:00:00Z', '2026-03-02', '2026-03-02T12:00:00', 'unknown', undefined])
    expect(inTopicWindow(input, now)).toBe(false)
})

it('按用户加载系列和授权来源，保留零热度与缺失热度的区别', async () => {
  const fetcher = feed()
  await expect(service.collect('bob', 'science')).rejects.toThrow()
  await expect(service.collect('alice', 'invented')).rejects.toThrow()
  expect(fetcher).not.toHaveBeenCalled()
  const data = await service.collect('alice', 'science')
  expect(fetcher).toHaveBeenCalledWith(new URL('https://feed.example/items'), expect.objectContaining({
    headers: expect.objectContaining({ Authorization: 'Bearer test-token' }) }))
  expect(data.items).toHaveLength(2)
  expect(data.items[0]).not.toHaveProperty('heat')
  expect(data.items[1]).toMatchObject({ heat: 0, sourceId: 'feed', publishedAt: iso(-72) })
  expect(data.categorySnapshot.name).toBe('科学')
  await expect(service.dataset('bob', data.id)).rejects.toThrow()
})

it('保存分析标识、校验证据、幂等确认完整候选', async () => {
  const { id, candidate, output } = await setupSelection()
  vi.setSystemTime(now + 96 * 3600000)
  const run = vi.spyOn(calls, 'run').mockResolvedValueOnce(JSON.stringify({
    candidates: [{ ...candidate, evidenceIds: ['invented'] }] })).mockResolvedValueOnce(output)
  await expect(service.analyze('alice', id, false)).rejects.toThrow()
  expect((await service.selection('alice', id)).status).toBe('FAILED')
  const analyzed = await service.analyze('alice', id, false)
  expect(run.mock.calls[0]![0]).toMatchObject({ taskId: id, userId: 'alice', modelId: 'm' })
  expect(run.mock.calls[1]![0].operationId).not.toBe(run.mock.calls[0]![0].operationId)
  const candidateId = analyzed.candidates[0].id
  await expect(service.confirm('bob', id, candidateId)).rejects.toThrow()
  await expect(service.confirm('alice', id, 'forged')).rejects.toThrow()
  const one = await service.confirm('alice', id, candidateId)
  expect(one).toMatchObject({ status: 'CONFIRMED', confirmedTopic: { id: candidateId, ...candidate } })
  vi.setSystemTime(now + 120 * 3600000)
  expect(await service.confirm('alice', id, candidateId)).toEqual(one)
  await expect(service.confirm('alice', id, 'other')).rejects.toThrow()
})

it('只在已知失败后更换调用 ID，缺失或未知回执仅按原 ID 对账', async () => {
  const { id, output } = await setupSelection()
  const run = vi.spyOn(calls, 'run').mockRejectedValueOnce(new AiError('MODEL_MUST_BE_DISCOVERED'))
    .mockRejectedValueOnce(new AiError('UNKNOWN_OUTCOME', true)).mockResolvedValueOnce(output)
  await expect(service.analyze('alice', id, false)).rejects.toThrow()
  expect((await service.selection('alice', id)).status).toBe('FAILED')
  await expect(service.analyze('alice', id, false)).rejects.toThrow()
  const restarted = new TopicsService(db, calls)
  expect((await restarted.selection('alice', id)).status).toBe('UNKNOWN')
  await expect(restarted.analyze('alice', id, false)).rejects.toThrow()
  expect(run).toHaveBeenCalledTimes(2)
  const call = run.mock.calls[1]![0]
  expect(call.operationId).not.toBe(run.mock.calls[0]![0].operationId)
  const lookup = vi.spyOn(calls, 'receipt')
  await expect(restarted.analyze('alice', id, true)).rejects.toThrow('待核对')
  db.execution.create({ data: { ...call, productionText: true, status: 'UNKNOWN_OUTCOME' } })
  await expect(restarted.analyze('alice', id, true)).rejects.toThrow('待核对')
  expect(await restarted.selection('alice', id)).toMatchObject({ status: 'UNKNOWN', operationId: call.operationId })
  expect(run).toHaveBeenCalledTimes(2)
  expect(lookup.mock.calls).toEqual([[call.operationId, 'alice'], [call.operationId, 'alice']])
  db.execution.update({ where: { operationId: call.operationId }, data: { status: 'FAILED' } })
  await expect(restarted.analyze('alice', id, true)).rejects.toThrow('分析失败')
  expect(run).toHaveBeenCalledTimes(2)
  const retried = await restarted.analyze('alice', id, false)
  expect(retried.status).toBe('ANALYZED')
  expect(retried.operationId).not.toBe(call.operationId)
})

it('进程重启后用原 operationId 和提示词取回中断分析', async () => {
  const { id, output } = await setupSelection()
  let finish!: (value: string) => void
  const waiting = new Promise<string>(resolve => { finish = resolve })
  const run = vi.spyOn(calls, 'run').mockReturnValueOnce(waiting)
  const first = service.analyze('alice', id, false)
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
  const running = await service.selection('alice', id)
  await expect(service.analyze('alice', id, true)).rejects.toThrow()
  finish(output)
  await first
  // Simulate loss of the local completion write after a successful receipt.
  const { prompt, ...identity } = run.mock.calls[0]![0]
  db.execution.create({ data: { ...identity, requestDigest: createHash('sha256').update(prompt).digest('hex'),
    promptLength: Buffer.byteLength(prompt), productionText: true, status: 'SUCCESS', output: { text: output } } })
  db.topicSelection.update({ where: { id }, data: { status: 'RUNNING', candidates: [] } })
  await db.onModuleDestroy()
  db = new DatabaseService({ root })
  calls = new ProductionTextCalls(db)
  service = new TopicsService(db, calls)
  const replay = vi.spyOn(calls, 'run')
  const lookup = vi.spyOn(calls, 'receipt')
  vi.setSystemTime(now + 168 * 3600000)
  await expect(service.analyze('alice', id, false)).rejects.toThrow()
  expect((await service.analyze('alice', id, true)).status).toBe('ANALYZED')
  expect(lookup).toHaveBeenCalledWith(running.operationId, 'alice')
  expect(replay).not.toHaveBeenCalled()
})

it('提示词和返回校验覆盖全部八项，拒绝缺项、空值、非文本和额外字段', { timeout: 30000 }, async () => {
  const { id, candidate } = await setupSelection()
  const run = vi.spyOn(calls, 'run')
  const { evidenceIds, ...fields } = candidate
  for (const key of Object.keys(fields)) {
    run.mockResolvedValueOnce(JSON.stringify({ candidates: [{ ...candidate, [key]: undefined }] }))
    await expect(service.analyze('alice', id, false)).rejects.toThrow('分析失败')
    expect(run.mock.lastCall![0].prompt).toContain(`"${key}"`)
  }
  for (const invalid of [{ title: ' ' }, { angle: 42 }, { extra: true }, { evidenceIds: [] }, { title: '字'.repeat(501) }]) {
    run.mockResolvedValueOnce(JSON.stringify({ candidates: [{ ...fields, evidenceIds, ...invalid }] }))
    await expect(service.analyze('alice', id, false)).rejects.toThrow('分析失败')
  }
})

it('选题采集允许缺少资料链接，旧采集仍要求链接，两者都校验已提供的 URL', async () => {
  const item = { title: '无链接热点', summary: '来源摘要', publishedAt: iso(0), url: undefined as string | undefined }
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    items: [item],
  }))))
  const legacy = new FactoryConnections()
  const dataset = await service.collect('alice', 'science')
  expect(dataset.items[0]).not.toHaveProperty('url')
  await expect(legacy.collect('alice', source, '科学')).rejects.toThrow('url')
  item.url = 'file:///etc/passwd'
  await expect(service.collect('alice', 'science')).rejects.toThrow()
  await expect(legacy.collect('alice', source, '科学')).rejects.toThrow('URL')
})

it('所有接口声明权限，触发模型调用需要执行权限', () => {
  const routes = TopicsController.prototype
  for (const method of [routes.dataset, routes.selection]) expect(Reflect.getMetadata('permissions', method)).toEqual(['tasks.read'])
  for (const method of [routes.collect, routes.prepare]) expect(Reflect.getMetadata('permissions', method)).toEqual(['tasks.create'])
  expect(Reflect.getMetadata('permissions', routes.analyze)).toEqual(['tasks.update', 'executions.create'])
  expect(Reflect.getMetadata('permissions', routes.confirm)).toEqual(['tasks.update'])
})
