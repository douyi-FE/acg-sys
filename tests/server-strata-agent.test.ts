import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { StrataAgent } from '../apps/server/src/automation/strata'
import { defaultConfig, emptyState, runFactory, type FactoryAdapters } from '../apps/server/src/automation/engine'

describe('Strata actual HTTP contract', () => {
  let server: Server, host: string, previous: string | undefined
  let frames: unknown[], requests: { path: string; body: Record<string, unknown> }[]
  let status: string, stall: boolean, stopFailure: boolean, stopPending: boolean
  const result = () => ({
    title: '研究文章', body: '事实来自 https://news.example/item', seriesName: '科技',
    original: false, references: [{ title: '新闻', url: 'https://news.example/item', summary: '报道摘要', publishedAt: 'unknown' }],
  })
  beforeEach(async () => {
    previous = process.env.FACTORY_ALLOWED_HOSTS
    status = 'idle'; stall = false; stopFailure = false; stopPending = false; requests = []
    frames = [
      { type: 'queued' }, { type: 'start', agent: true, mode: 'plan', demo: false },
      { type: 'reasoning', text: '研究' },
      { type: 'agent-tool', tool: { name: 'web_search', state: 'done', result: 'https://news.example/item', args: { query: '科技' } } },
      { type: 'delta', text: JSON.stringify(result()) }, { type: 'done', finishReason: 'stop' },
    ]
    server = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += chunk
      requests.push({ path: req.url!, body: raw ? JSON.parse(raw) : {} })
      res.setHeader('Content-Type', 'application/json')
      if (req.url === '/api/agent/status') return res.end(JSON.stringify({ state: status }))
      if (req.url === '/api/native') return res.end(JSON.stringify({ instances: [{ id: 'instance-1', status: 'ready', label: '真实实例' }] }))
      if (req.url === '/api/model-providers') return res.end(JSON.stringify({ connections: [{ id: 'provider', name: 'API', models: [{ id: 'remote-1' }] }] }))
      if (req.url === '/api/chat/stop') { res.statusCode = stopFailure ? 500 : 200; return res.end(JSON.stringify(stopPending ? { stopped: false, pending: true } : { stopped: true })) }
      res.setHeader('Content-Type', 'application/x-ndjson')
      res.flushHeaders()
      if (stall) return
      const data = Buffer.from(frames.map(f => JSON.stringify(f)).join('\n') + '\n')
      // Split every UTF-8 byte, including Chinese characters and JSON frame boundaries.
      for (const byte of data) res.write(Buffer.from([byte]))
      res.end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing port')
    host = `http://127.0.0.1:${address.port}`
    process.env.FACTORY_ALLOWED_HOSTS = `127.0.0.1:${address.port}`
  })
  afterEach(async () => {
    if (previous === undefined) delete process.env.FACTORY_ALLOWED_HOSTS
    else process.env.FACTORY_ALLOWED_HOSTS = previous
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const config = () => {
    const c = defaultConfig()
    c.engine = 'strata'; c.enabled = true
    c.strata = { ...c.strata!, nativeModelId: 'instance-1', domains: 'news.example' }
    return c
  }
  it('validates status/models, split NDJSON and Plan body with isolated session', async () => {
    const article = await new StrataAgent(host).research(config(), [])
    expect(article.references[0]?.retrievedAt).toBeTruthy()
    const body = requests.find(r => r.path === '/api/chat/stream')!.body
    expect(body).toMatchObject({ mode: 'plan', agent: true, tools: true, nativeModelId: 'instance-1' })
    expect(body.sessionId).toMatch(/^factory-/)
    expect(body).not.toHaveProperty('targets')
    expect(requests.some(r => r.path.endsWith('/stop'))).toBe(false)
  })
  it('sends actual remote connection/model choice', async () => {
    const c = config()
    Object.assign(c.strata!, { nativeModelId: '', connectionId: 'provider', remoteModelId: 'remote-1' })
    await new StrataAgent(host).research(c, [])
    expect(requests.find(r => r.path.endsWith('/stream'))?.body.remoteModel).toEqual({ connectionId: 'provider', modelId: 'remote-1' })
  })
  it.each([
    ['no agent', 1, { type: 'start', agent: false, mode: 'plan' }],
    ['wrong permission', 1, { type: 'start', agent: true, mode: 'bypass' }],
    ['fallback', 1, { type: 'notice', code: 'agent-unavailable' }],
    ['failure', 3, { type: 'error', message: 'failure' }],
    ['tool error', 3, { type: 'agent-tool', tool: { name: 'web_fetch', state: 'error' } }],
    ['approval', 3, { type: 'agent-tool', tool: { name: 'web_search', state: 'proposed' } }],
    ['publishing tool', 3, { type: 'agent-tool', tool: { name: 'publish', state: 'running' } }],
    ['no web', 3, { type: 'reasoning', text: 'not evidence' }],
    ['unfinished', 5, { type: 'reasoning', text: 'still working' }],
  ])('blocks %s and actively stops session', async (_name, index, replacement) => {
    frames[index as number] = replacement
    await expect(new StrataAgent(host).research(config(), [])).rejects.toThrow('STRATA_')
    expect(requests.at(-1)?.path).toBe('/api/chat/stop')
  })
  it.each(['invented', 'outside-domain', 'missing-time', 'missing-citation'])('rejects %s sources', async kind => {
    const data = result()
    if (kind === 'invented') data.references[0]!.url = 'https://news.example/fake'
    if (kind === 'missing-time') data.references[0]!.publishedAt = ''
    if (kind === 'missing-citation') data.body = '没有引用'
    const c = config()
    if (kind === 'outside-domain') c.strata!.domains = 'other.example'
    frames[4] = { type: 'delta', text: JSON.stringify(data) }
    await expect(new StrataAgent(host).research(c, [])).rejects.toThrow('STRATA_')
  })
  it('allows explicitly original output without web evidence', async () => {
    const c = config(); c.mode = 'original'
    frames.splice(3, 1)
    frames[3] = { type: 'delta', text: JSON.stringify({ ...result(), original: true, references: [] }) }
    expect((await new StrataAgent(host).research(c, [])).original).toBe(true)
  })
  it('blocks web calls in original mode', async () => {
    const c = config(); c.mode = 'original'
    await expect(new StrataAgent(host).research(c, [])).rejects.toThrow('ORIGINAL_WEB_FORBIDDEN')
  })
  it('accepts successful web_fetch URL evidence', async () => {
    frames[3] = { type: 'agent-tool', tool: { name: 'web_fetch', state: 'done', args: { url: 'https://news.example/item' }, result: '网页实际正文' } }
    expect((await new StrataAgent(host).research(config(), [])).references).toHaveLength(1)
  })
  it('rejects malformed structured output', async () => {
    frames[4] = { type: 'delta', text: 'not JSON' }
    await expect(new StrataAgent(host).research(config(), [])).rejects.toThrow()
    expect(requests.at(-1)?.path).toBe('/api/chat/stop')
  })
  it('rejects missing Harness before generation', async () => {
    status = 'unavailable'
    await expect(new StrataAgent(host).research(config(), [])).rejects.toThrow('UNAVAILABLE')
    expect(requests).toHaveLength(1)
  })
  it('rejects missing model without starting a session', async () => {
    const c = config(); c.strata!.nativeModelId = 'missing'
    await expect(new StrataAgent(host).research(c, [])).rejects.toThrow('SELECTION')
    expect(requests).toHaveLength(3)
  })
  it('bounds the entire stream and stops on timeout', async () => {
    stall = true
    await expect(new StrataAgent(host, undefined, 150).research(config(), [])).rejects.toThrow('TIMEOUT')
    expect(requests.at(-1)?.path).toBe('/api/chat/stop')
  })
  it('bounds stream size', async () => {
    await expect(new StrataAgent(host, undefined, 5000, 20).research(config(), [])).rejects.toThrow('TOO_LARGE')
    expect(requests.at(-1)?.path).toBe('/api/chat/stop')
  })
  it('reports unconfirmed cancellation', async () => {
    stopFailure = true; frames[1] = { type: 'error' }
    await expect(new StrataAgent(host).research(config(), [])).rejects.toThrow('STOP_UNCONFIRMED')
  })
  it('does not treat HTTP 200 with pending stop as confirmed cancellation', async () => {
    stopPending = true; frames[1] = { type: 'error' }
    await expect(new StrataAgent(host).research(config(), [])).rejects.toThrow('STOP_UNCONFIRMED')
  })
  it('passes Agent result through existing classification/review snapshots, never gives publishing to Agent', async () => {
    const state = emptyState(), c = config()
    c.strata!.hostUrl = host
    const adapters: FactoryAdapters = {
      id: () => 'one', series: async () => [],
      ensureSeries: async name => ({ id: 'series', name, description: '', requireHumanReview: true }),
      research: (cfg, rows) => new StrataAgent(host).research(cfg, rows),
      collect: async () => { throw new Error('legacy collector called') },
      generate: async () => { throw new Error('legacy model called') },
      publish: async () => { throw new Error('must await review') }, save: async () => {},
    }
    await runFactory(c, state, adapters)
    expect(state.runs[0]?.status).toBe('COMPLETED')
    expect(state.articles[0]).toMatchObject({ status: 'AWAITING_REVIEW', series: { name: '科技', requireHumanReview: true }, research: { engine: 'strata', simulated: false } })
  })
})
