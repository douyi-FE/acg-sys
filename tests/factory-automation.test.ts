import { describe, expect, it, vi } from 'vitest'
import { defaultConfig, dispatch, emptyState, generationPrompt, runFactory, type FactoryAdapters, type Series } from '../apps/server/src/automation/engine'

function fixture(review = true) {
  let seq = 0
  const series: Series[] = [{ id: 'series', name: '科学', description: '科学知识', requireHumanReview: review }]
  const config = { ...defaultConfig(), enabled: true, modelId: 'model',
    sources: [{ id: 'source', name: '授权来源', baseUrl: 'https://example.com', path: '/items', credentialRef: 'source' }],
    targets: [{ id: 'target', name: '发布目标', baseUrl: 'https://example.com', path: '/publish', credentialRef: 'target', account: 'account' }] }
  const state = emptyState()
  const adapters: FactoryAdapters = {
    id: () => `id-${++seq}`,
    series: async () => series,
    ensureSeries: vi.fn(async name => ({ id: 'new', name, description: '', requireHumanReview: true })),
    collect: vi.fn(async () => [{ title: '科学进展', url: 'https://example.com/news', summary: '来源中的事实' }]),
    generate: vi.fn(async () => ({ title: '文章', body: '来源事实与分析', seriesName: '科学' })),
    publish: vi.fn(async () => ({ externalId: 'external-1' })),
    save: vi.fn(async () => {}),
  }
  return { config, state, adapters, series }
}
describe('article automation', () => {
  it('requires explicit enablement', async () => {
    const f = fixture(); f.config.enabled = false
    await expect(runFactory(f.config, f.state, f.adapters)).rejects.toThrow('显式启用')
    expect(f.adapters.collect).not.toHaveBeenCalled()
  })
  it('passes source references to generation, snapshots review, and never publishes pending content', async () => {
    const f = fixture()
    await runFactory(f.config, f.state, f.adapters)
    expect(f.adapters.generate).toHaveBeenCalledWith('model', expect.stringContaining('https://example.com/news'))
    expect(f.state.articles[0]?.status).toBe('AWAITING_REVIEW')
    f.series[0]!.requireHumanReview = false
    expect(f.state.articles[0]?.series.requireHumanReview).toBe(true)
    await dispatch(f.state.articles[0]!, f.state, f.adapters)
    expect(f.adapters.publish).not.toHaveBeenCalled()
  })
  it('publishes once after approval with a stable idempotency key', async () => {
    const f = fixture()
    await runFactory(f.config, f.state, f.adapters)
    const article = f.state.articles[0]!
    article.status = 'APPROVED'
    await dispatch(article, f.state, f.adapters)
    await dispatch(article, f.state, f.adapters)
    expect(f.adapters.publish).toHaveBeenCalledTimes(1)
    expect(f.adapters.publish).toHaveBeenCalledWith(f.config.targets[0], article, `${article.id}:target`)
    expect(article.deliveries[0]?.status).toBe('PUBLISHED')
  })
  it('automatically publishes only for an explicitly review-free series', async () => {
    const f = fixture(false)
    await runFactory(f.config, f.state, f.adapters)
    expect(f.state.articles[0]?.deliveries[0]?.status).toBe('PUBLISHED')
  })
  it('creates unmatched series with review required', async () => {
    const f = fixture(); f.series.length = 0
    await runFactory(f.config, f.state, f.adapters)
    expect(f.adapters.ensureSeries).toHaveBeenCalledWith('科学')
    expect(f.state.articles[0]?.series.requireHumanReview).toBe(true)
  })
  it('deduplicates the same source across runs', async () => {
    const f = fixture()
    await runFactory(f.config, f.state, f.adapters)
    await runFactory(f.config, f.state, f.adapters)
    expect(f.state.articles).toHaveLength(1)
    expect(f.adapters.generate).toHaveBeenCalledTimes(1)
  })
  it('queries using series name and description', async () => {
    const f = fixture(); f.config.mode = 'research'; f.config.seriesId = 'series'
    await runFactory(f.config, f.state, f.adapters)
    expect(f.adapters.collect).toHaveBeenCalledWith(f.config.sources[0], '科学\n科学知识')
  })
  it('original creation performs no search and makes no realtime claim', async () => {
    const f = fixture(); f.config.mode = 'original'; f.config.seriesId = 'series'
    await runFactory(f.config, f.state, f.adapters)
    expect(f.adapters.collect).not.toHaveBeenCalled()
    expect(f.state.articles[0]?.references).toEqual([])
    expect(generationPrompt('original', [], f.series)).toContain('禁止声称来自实时热点')
  })
  it('blocks missing sources and inaccessible selected series', async () => {
    const f = fixture(); f.config.sources = []
    await runFactory(f.config, f.state, f.adapters)
    expect(f.state.runs[0]?.status).toBe('BLOCKED')
    f.config.mode = 'original'; f.config.seriesId = 'other-user-series'
    await runFactory(f.config, f.state, f.adapters)
    expect(f.state.runs[0]?.status).toBe('BLOCKED')
    expect(f.adapters.generate).not.toHaveBeenCalled()
  })
  it('never retries ambiguous publication or treats an empty receipt as success', async () => {
    const f = fixture(false)
    f.adapters.publish = vi.fn(async () => ({ externalId: '' }))
    await runFactory(f.config, f.state, f.adapters)
    expect(f.state.articles[0]?.deliveries[0]?.status).toBe('UNKNOWN')
    await dispatch(f.state.articles[0]!, f.state, f.adapters)
    expect(f.adapters.publish).toHaveBeenCalledTimes(1)
  })
  it('does not send before SENDING was durably saved', async () => {
    const f = fixture()
    await runFactory(f.config, f.state, f.adapters)
    const article = f.state.articles[0]!
    article.status = 'APPROVED'
    f.adapters.save = async () => { throw new Error('DB unavailable') }
    await expect(dispatch(article, f.state, f.adapters)).rejects.toThrow('DB unavailable')
    expect(f.adapters.publish).not.toHaveBeenCalled()
  })
  it('treats removed authorization as NOT_CONFIGURED before sending', async () => {
    const f = fixture(false)
    f.adapters.canPublish = () => false
    await runFactory(f.config, f.state, f.adapters)
    expect(f.state.articles[0]?.deliveries[0]?.status).toBe('NOT_CONFIGURED')
    expect(f.adapters.publish).not.toHaveBeenCalled()
  })
  it('keeps separate results for multiple targets when one outcome is unknown', async () => {
    const f = fixture(false)
    f.config.targets.push({ ...f.config.targets[0]!, id: 'second' })
    f.adapters.publish = vi.fn(async target => {
      if (target.id === 'target') throw new Error('response lost')
      return { externalId: 'second-receipt' }
    })
    await runFactory(f.config, f.state, f.adapters)
    expect(f.state.articles[0]?.deliveries.map(d => d.status)).toEqual(['UNKNOWN', 'PUBLISHED'])
    await dispatch(f.state.articles[0]!, f.state, f.adapters)
    expect(f.adapters.publish).toHaveBeenCalledTimes(2)
  })
  it('missing account is NOT_CONFIGURED and simulated receipts remain SIMULATED', async () => {
    const f = fixture(false); f.config.targets[0]!.account = ''
    await runFactory(f.config, f.state, f.adapters)
    expect(f.state.articles[0]?.deliveries[0]?.status).toBe('NOT_CONFIGURED')
    expect(f.adapters.publish).not.toHaveBeenCalled()
    const g = fixture(false)
    g.adapters.publish = async () => ({ externalId: 'demo:1', simulated: true })
    await runFactory(g.config, g.state, g.adapters)
    expect(g.state.articles[0]?.deliveries[0]?.status).toBe('SIMULATED')
  })
})
