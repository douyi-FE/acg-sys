import 'reflect-metadata'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FactoryAutomationController, parseConfig } from '../apps/server/src/automation/controller'
import { defaultConfig, emptyState, type FactoryState, type Series } from '../apps/server/src/automation/engine'
import type { DatabaseService } from '../apps/server/src/database/database.service'
import type { RequestUser } from '../apps/server/src/common/permissions'
import { encryptSecret } from '../apps/server/src/ai/transport'

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })
function setup() {
  type Row = { userId: string; config: ReturnType<typeof defaultConfig>; state: FactoryState; busy: boolean; lockToken: string | null; lockStartedAt: Date | null }
  const rows = new Map<string, Row>()
  const seriesRows = new Map<string, Series & { userId: string }>()
  type Data = Partial<Omit<Row, 'userId'>>
  const db = {
    factoryAutomation: {
      upsert: vi.fn(async ({ where: { userId } }: { where: { userId: string } }) => {
        if (!rows.has(userId)) rows.set(userId, { userId, config: defaultConfig(), state: emptyState(), busy: false, lockToken: null, lockStartedAt: null })
        return structuredClone(rows.get(userId)!)
      }),
      findUnique: vi.fn(async ({ where: { userId } }: { where: { userId: string } }) => structuredClone(rows.get(userId) ?? null)),
      updateMany: vi.fn(async ({ where, data }: { where: Partial<Row> & { userId: string }; data: Data }) => {
        const row = rows.get(where.userId)!
        if (!row || Object.entries(where).some(([key, value]) => {
          const actual = row[key as keyof Row]
          return value instanceof Date ? !(actual instanceof Date) || value.getTime() !== actual.getTime() : actual !== value
        })) return { count: 0 }
        Object.assign(row, structuredClone(data)); return { count: 1 }
      }),
      update: vi.fn(async ({ where: { userId }, data }: { where: { userId: string }; data: Data }) => {
        Object.assign(rows.get(userId)!, structuredClone(data))
        return structuredClone(rows.get(userId)!)
      }),
    },
    contentSeries: {
      findMany: vi.fn(async (): Promise<Series[]> => []),
      findFirst: vi.fn(async ({ where }: { where: { userId: string; name: string } }) =>
        [...seriesRows.values()].find(row => row.userId === where.userId && row.name === where.name) ?? null),
      upsert: vi.fn(async ({ where, create }: { where: { id: string }; create: Series & { userId: string } }) => {
        if (!seriesRows.has(where.id)) seriesRows.set(where.id, create)
        return seriesRows.get(where.id)!
      }),
      updateMany: vi.fn(async ({ where }: { where: { id: string; userId: string } }) => ({ count: where.id === 'series' && where.userId === 'owner' ? 1 : 0 })),
    },
    auditLog: { create: vi.fn(async () => ({})) },
    aIModel: { findUnique: vi.fn(async () => ({
      enabled: true, remoteId: 'text-model', service: { enabled: true, kind: 'OPENAI', baseUrl: 'https://llm.example/v1' },
    })) },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
  }
  const controller = new FactoryAutomationController(db as unknown as DatabaseService)
  const req = (id: string) => ({ user: { id, permissions: ['tasks.read', 'tasks.create', 'tasks.update'] } as RequestUser })
  return { controller, db, req, rows, seriesRows }
}
describe('factory automation controller boundaries', () => {
  it('binds encrypted Strata gateway secrets to user, purpose and exact destination', async () => {
    const f = setup()
    vi.stubEnv('AI_SECRET_KEY', 'a'.repeat(64))
    vi.stubEnv('FACTORY_ALLOWED_HOSTS', 'gateway.example,other.example')
    const cfg = defaultConfig()
    cfg.engine = 'strata'
    cfg.strata = { ...cfg.strata!, hostUrl: 'https://gateway.example', credentialRef: 'agent' }
    vi.stubEnv('FACTORY_CREDENTIALS_JSON', JSON.stringify({ owner: { agent: { baseUrl: cfg.strata.hostUrl, purpose: 'strata', secretEncrypted: encryptSecret('gateway-secret') } } }))
    const fetcher = vi.fn(async (url: URL, init: RequestInit) => {
      expect(init.headers).toMatchObject({ Authorization: 'Bearer gateway-secret' })
      return new Response(JSON.stringify(url.pathname.endsWith('/status') ? { state: 'idle' } : url.pathname.endsWith('/native') ? { instances: [] } : { connections: [] }))
    })
    vi.stubGlobal('fetch', fetcher)
    await expect(f.controller.inspectStrata(f.req('owner'), cfg)).resolves.toMatchObject({ state: 'idle', choices: [] })
    expect(fetcher).toHaveBeenCalledTimes(3)
    await expect(f.controller.inspectStrata(f.req('other'), cfg)).rejects.toThrow('用户专属')
    cfg.strata.hostUrl = 'https://other.example'
    await expect(f.controller.inspectStrata(f.req('owner'), cfg)).rejects.toThrow('用户专属')
    expect(fetcher).toHaveBeenCalledTimes(3)
  })
  it('rejects model /v1 URLs, permission overrides and unsafe domain scope', () => {
    vi.stubEnv('FACTORY_ALLOWED_HOSTS', '127.0.0.1:3001')
    const cfg = defaultConfig()
    cfg.engine = 'strata'; cfg.strata!.hostUrl = 'http://127.0.0.1:3001/v1'
    expect(() => parseConfig(cfg)).toThrow('HOST_REQUIRED')
    cfg.strata!.hostUrl = 'http://127.0.0.1:3001'
    expect(() => parseConfig({ ...cfg, strata: { ...cfg.strata, mode: 'bypass' } })).toThrow()
    cfg.strata!.domains = 'https://example.com/path'
    expect(() => parseConfig(cfg)).toThrow('域名')
  })
  it('rejects unsafe origins, duplicate IDs, obsolete scheduling and forged owner fields', () => {
    vi.stubEnv('FACTORY_ALLOWED_HOSTS', 'authorized.example')
    const source = { id: 's', name: 'source', baseUrl: 'https://evil.example', path: '/items', credentialRef: 'c' }
    expect(() => parseConfig({ ...defaultConfig(), sources: [source] })).toThrow('白名单')
    source.baseUrl = 'https://authorized.example'
    expect(parseConfig({ ...defaultConfig(), sources: [source] }).sources).toHaveLength(1)
    expect(() => parseConfig({ ...defaultConfig(), targets: [source, source] })).toThrow('ID 重复')
    expect(() => parseConfig({ ...defaultConfig(), intervalMinutes: -1 })).toThrow()
    expect(() => parseConfig({ ...defaultConfig(), userId: 'forged' })).toThrow()
  })
  it('isolates configuration and article review by authenticated user', async () => {
    const f = setup()
    await f.controller.configure(f.req('owner'), { ...defaultConfig(), enabled: true })
    const other = await f.controller.get(f.req('other'))
    expect(other.config).toMatchObject({ enabled: false })
    await expect(f.controller.review(f.req('other'), 'owner-article', { approve: true })).rejects.toThrow('文章不存在')
    expect(f.db.contentSeries.findMany).toHaveBeenCalledWith({ where: { userId: 'other' } })
  })
  it('requires second confirmation to disable review and enforces series ownership', async () => {
    const f = setup()
    await expect(f.controller.policy(f.req('owner'), 'series', { requireHumanReview: false })).rejects.toThrow('二次确认')
    expect(f.db.contentSeries.updateMany).not.toHaveBeenCalled()
    const input = { requireHumanReview: false, confirmation: '确认关闭文章人工审核' }
    await expect(f.controller.policy(f.req('other'), 'series', input)).rejects.toThrow('系列不存在')
    await f.controller.policy(f.req('owner'), 'series', input)
    expect(f.db.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ userId: 'owner', action: 'series.article-review-policy' }),
    }))
  })
  it('rejects a competing run when durable lock is already held', async () => {
    const f = setup()
    await f.controller.get(f.req('owner'))
    f.rows.get('owner')!.busy = true
    await expect(f.controller.run(f.req('owner'))).rejects.toThrow('中断待运维核对')
    expect(f.rows.get('owner')!.busy).toBe(true)
  })
  it('persists blocked runs without calling an AI when model is not configured', async () => {
    const f = setup()
    await f.controller.configure(f.req('owner'), { ...defaultConfig(), enabled: true })
    await f.controller.run(f.req('owner'))
    expect(f.rows.get('owner')!.state.runs[0]).toMatchObject({ status: 'BLOCKED', message: 'NOT_CONFIGURED: AI 模型' })
    expect(f.rows.get('owner')!.busy).toBe(false)
  })
  it('releases a lock on ordinary failure and exposes no lock token', async () => {
    const f = setup()
    await expect(f.controller.run(f.req('owner'))).rejects.toThrow('显式启用')
    expect(f.rows.get('owner')!.busy).toBe(false)
    expect(await f.controller.get(f.req('owner'))).not.toHaveProperty('lockToken')
    await f.controller.configure(f.req('owner'), { ...defaultConfig(), enabled: true })
    await f.controller.run(f.req('owner'))
    expect(f.rows.get('owner')!.state.runs).toHaveLength(1)
  })
  it('rejects fresh lock recovery; stale recovery preserves unknown publication and fences old worker', async () => {
    const f = setup()
    await f.controller.get(f.req('owner'))
    const row = f.rows.get('owner')!
    row.busy = true; row.lockToken = 'old-token'; row.lockStartedAt = new Date()
    await expect(f.controller.recover(f.req('owner'))).rejects.toThrow('超过一小时')
    await expect(f.controller.recover(f.req('other'))).rejects.toThrow('超过一小时')
    row.lockStartedAt = new Date(Date.now() - 3600001)
    row.state.runs.push({ id: 'run', status: 'RUNNING', message: '', createdAt: new Date().toISOString() })
    row.state.articles.push({
      id: 'article', inputKey: 'source', title: '文章', body: '内容', mode: 'hotspots', references: [],
      series: { id: 'series', name: '系列', description: '', requireHumanReview: false },
      status: 'APPROVED', createdAt: new Date().toISOString(),
      deliveries: [{ key: 'key', status: 'SENDING', target: { id: 'target', name: '平台', baseUrl: '', path: '', credentialRef: '' } }],
    })
    expect((await f.controller.get(f.req('owner'))).recoverable).toBe(true)
    const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher)
    await f.controller.recover(f.req('owner'))
    expect(row.busy).toBe(false)
    expect(row.state.runs[0]?.status).toBe('BLOCKED')
    expect(row.state.articles[0]?.deliveries[0]?.status).toBe('UNKNOWN')
    expect(fetcher).not.toHaveBeenCalled()
    expect(await f.db.factoryAutomation.updateMany({
      where: { userId: 'owner', busy: true, lockToken: 'old-token' }, data: { state: emptyState() },
    })).toEqual({ count: 0 })
    expect(row.state.articles).toHaveLength(1)
    await f.controller.configure(f.req('owner'), defaultConfig())
  })
  it('unknown publication releases the workspace without allowing article replay', async () => {
    const f = setup()
    vi.stubEnv('FACTORY_ALLOWED_HOSTS', 'authorized.example')
    vi.stubEnv('FACTORY_CREDENTIALS_JSON', JSON.stringify({ owner: {
      publish: { token: 'secret', baseUrl: 'https://authorized.example', path: '/publish', account: 'account' },
    } }))
    await f.controller.get(f.req('owner'))
    const row = f.rows.get('owner')!
    row.state.articles.push({
      id: 'article', inputKey: 'source', title: '文章', body: '内容', mode: 'hotspots', references: [],
      series: { id: 'series', name: '系列', description: '', requireHumanReview: true },
      status: 'AWAITING_REVIEW', createdAt: new Date().toISOString(),
      deliveries: [{ key: 'key', status: 'READY', target: { id: 'target', name: '平台', baseUrl: 'https://authorized.example', path: '/publish', credentialRef: 'publish', account: 'account' } }],
    })
    const fetcher = vi.fn(async () => { throw new Error('response lost') })
    vi.stubGlobal('fetch', fetcher)
    await f.controller.review(f.req('owner'), 'article', { approve: true })
    expect(row.state.articles[0]?.deliveries[0]?.status).toBe('UNKNOWN')
    expect(row.busy).toBe(false)
    await f.controller.configure(f.req('owner'), defaultConfig())
    await expect(f.controller.review(f.req('owner'), 'article', { approve: true })).rejects.toThrow('已审核')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('executes backend source, LLM and publication contracts with mocked HTTP only', async () => {
    const f = setup()
    vi.stubEnv('FACTORY_ALLOWED_HOSTS', 'authorized.example')
    vi.stubEnv('ALLOWED_AI_HOSTS', 'llm.example')
    vi.stubEnv('FACTORY_CREDENTIALS_JSON', JSON.stringify({ owner: {
      source: { token: 'test-source', baseUrl: 'https://authorized.example', path: '/items' },
      publish: { token: 'test-publish', baseUrl: 'https://authorized.example', path: '/publish', account: 'account' },
    } }))
    f.db.contentSeries.findMany.mockResolvedValue([{ id: 'series', name: '科学', description: '科学知识', requireHumanReview: true }])
    const fetcher = vi.fn(async (url: URL, init: RequestInit) => {
      if (url.pathname === '/items') return Response.json({ items: [{ title: '科学', url: 'https://source.example/fact', summary: '事实资料' }] })
      if (url.pathname === '/v1/chat/completions') {
        expect(String(init.body)).toContain('https://source.example/fact')
        return Response.json({ choices: [{ message: { content: JSON.stringify({ title: '文章', body: '正文', seriesName: '科学' }) } }] })
      }
      expect(url.pathname).toBe('/publish')
      expect(new Headers(init.headers).get('Idempotency-Key')).toBeTruthy()
      expect(JSON.parse(String(init.body))).toMatchObject({ account: 'account', title: '文章' })
      return Response.json({ externalId: 'published-123', url: 'https://authorized.example/article/123' })
    })
    vi.stubGlobal('fetch', fetcher)
    await f.controller.configure(f.req('owner'), { ...defaultConfig(), enabled: true, modelId: 'model',
      sources: [{ id: 's', name: '来源', baseUrl: 'https://authorized.example', path: '/items', credentialRef: 'source' }],
      targets: [{ id: 'p', name: '发布', baseUrl: 'https://authorized.example', path: '/publish', credentialRef: 'publish', account: 'account' }],
    })
    const state = await f.controller.run(f.req('owner'))
    expect(state.articles[0]?.status).toBe('AWAITING_REVIEW')
    expect(fetcher).toHaveBeenCalledTimes(2)
    // Later series/target edits cannot change an existing article's review or target snapshot.
    await f.controller.policy(f.req('owner'), 'series', { requireHumanReview: false, confirmation: '确认关闭文章人工审核' })
    await f.controller.configure(f.req('owner'), { ...defaultConfig(), enabled: true })
    expect(f.rows.get('owner')!.state.articles[0]?.series.requireHumanReview).toBe(true)
    await expect(f.controller.review(f.req('other'), state.articles[0]!.id, { approve: true })).rejects.toThrow('文章不存在')
    const article = await f.controller.review(f.req('owner'), state.articles[0]!.id, { approve: true })
    expect(article.deliveries[0]).toMatchObject({ status: 'PUBLISHED', externalId: 'published-123' })
    expect(fetcher).toHaveBeenCalledTimes(3)
    await expect(f.controller.review(f.req('owner'), article.id, { approve: true })).rejects.toThrow('已审核')
    await f.controller.run(f.req('owner'))
    expect(fetcher).toHaveBeenCalledTimes(3) // new config is blocked; existing publication is never replayed
  })
  it('creates and deduplicates auto series transactionally per user, never across users', async () => {
    const f = setup()
    vi.stubEnv('FACTORY_ALLOWED_HOSTS', 'authorized.example')
    vi.stubEnv('ALLOWED_AI_HOSTS', 'llm.example')
    const credential = { source: { token: 'test', baseUrl: 'https://authorized.example', path: '/items' } }
    vi.stubEnv('FACTORY_CREDENTIALS_JSON', JSON.stringify({ owner: credential, other: credential }))
    const fetcher = vi.fn(async (url: URL) => url.pathname === '/items'
      ? Response.json({ items: [
        { title: '一', url: 'https://source.example/one', summary: '一' },
        { title: '二', url: 'https://source.example/two', summary: '二' },
      ] })
      : Response.json({ choices: [{ message: { content: JSON.stringify({ title: '文章', body: '正文', seriesName: '新系列' }) } }] }))
    vi.stubGlobal('fetch', fetcher)
    for (const userId of ['owner', 'other']) {
      await f.controller.configure(f.req(userId), { ...defaultConfig(), enabled: true, modelId: 'model',
        sources: [{ id: 's', name: '来源', baseUrl: 'https://authorized.example', path: '/items', credentialRef: 'source' }],
      })
      const state = await f.controller.run(f.req(userId))
      expect(state.articles).toHaveLength(2)
      expect(new Set(state.articles.map(a => a.series.id)).size).toBe(1)
      expect(state.articles.every(a => a.status === 'AWAITING_REVIEW' && a.series.requireHumanReview)).toBe(true)
    }
    expect(f.seriesRows.size).toBe(2)
    expect(new Set([...f.seriesRows.values()].map(s => s.userId))).toEqual(new Set(['owner', 'other']))
    expect(f.db.contentSeries.upsert).toHaveBeenCalledTimes(2)
    const ownerIds = f.rows.get('owner')!.state.articles.map(a => a.series.id)
    expect(f.rows.get('other')!.state.articles.every(a => !ownerIds.includes(a.series.id))).toBe(true)
  })
})
