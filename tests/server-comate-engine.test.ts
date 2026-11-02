import { afterEach, describe, expect, it, vi } from 'vitest'
import { ComateEngine, fetchOfficialPlatformHotspots } from '../apps/server/src/automation/comate'
import { parseConfig } from '../apps/server/src/automation/controller'
import { defaultConfig, emptyState, runFactory, type FactoryAdapters } from '../apps/server/src/automation/engine'

afterEach(() => { vi.unstubAllGlobals() })

describe('Comate engine & official media hotspot collection', () => {
  it('validates Comate config and rejects unsupported platforms', () => {
    const cfg = defaultConfig()
    cfg.engine = 'comate'
    cfg.comate = { modelId: 'GLM-5.3-Flash', platforms: ['baidu', 'tencent', 'weibo'], prompt: '关注科技热点' }
    expect(parseConfig(cfg).comate).toEqual(cfg.comate)
    expect(() => parseConfig({ ...cfg, comate: { ...cfg.comate, platforms: ['unknown'] } })).toThrow('不支持的媒体官网平台')
  })

  it('parses Baidu, Tencent, Weibo and Xiaohongshu official hotspot pages', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url.includes('top.baidu.com')) {
        const sData = JSON.stringify({ data: { cards: [{ content: [{ word: '人工智能新突破', desc: '国产大模型进展', hotScore: '4980000' }] }] } })
        return new Response(`<html><!--s-data:${sData}--></html>`, { status: 200 })
      }
      if (url.includes('i.news.qq.com')) {
        return Response.json({ idlist: [{ newslist: [{ title: '量子计算芯片发布', url: 'https://view.inews.qq.com/a/20261029A01', abstract: '最新研发成果', timestamp: 1761700000 }] }] })
      }
      if (url.includes('weibo.com')) {
        return Response.json({ data: { realtime: [{ word: '航天员太空实验', label_name: '沸', num: 1200000 }] } })
      }
      const xhsState = JSON.stringify({ feed: { feeds: [{ id: 'note123', noteCard: { displayTitle: '秋日城市漫步指南' } }] } })
      return new Response(`<script>window.__INITIAL_STATE__=${xhsState}</script>`, { status: 200 })
    }))

    const now = new Date().toISOString()
    const baidu = await fetchOfficialPlatformHotspots('baidu', '', AbortSignal.timeout(5000), now)
    expect(baidu[0]).toMatchObject({ title: '【百度热搜】人工智能新突破', url: 'https://www.baidu.com/s?wd=%E4%BA%BA%E5%B7%A5%E6%99%BA%E8%83%BD%E6%96%B0%E7%AA%81%E7%A0%B4' })

    const tencent = await fetchOfficialPlatformHotspots('tencent', '', AbortSignal.timeout(5000), now)
    expect(tencent[0]).toMatchObject({ title: '【腾讯新闻】量子计算芯片发布', url: 'https://view.inews.qq.com/a/20261029A01' })

    const weibo = await fetchOfficialPlatformHotspots('weibo', '', AbortSignal.timeout(5000), now)
    expect(weibo[0]?.title).toContain('【微博热搜】航天员太空实验')

    const xhs = await fetchOfficialPlatformHotspots('xiaohongshu', '', AbortSignal.timeout(5000), now)
    expect(xhs[0]).toMatchObject({ title: '【小红书】秋日城市漫步指南', url: 'https://www.xiaohongshu.com/explore/note123' })
  })

  it('runs Comate CLI inspection and hotspot article generation through runFactory', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      const sData = JSON.stringify({ data: { cards: [{ content: [{ word: '人工智能新突破', desc: '国产大模型进展', hotScore: '4980000' }] }] } })
      return new Response(`<html><!--s-data:${sData}--></html>`, { status: 200 })
    }))
    const runner = vi.fn(async (args: string[]) => {
      if (args[0] === 'status') return '平台：内网 UUAP\n状态：已登录（用户 test）'
      if (args[0] === 'list-model') return JSON.stringify([{ modelId: 'glm-id', displayName: 'GLM-5.3-Flash' }])
      return JSON.stringify({
        status: 'ok',
        content: '```json\n{"title":"AI 算力与大模型演进","body":"依据百度热搜 https://www.baidu.com/s?wd=%E4%BA%BA%E5%B7%A5%E6%99%BA%E8%83%BD%E6%96%B0%E7%AA%81%E7%A0%B4 报道整理。","seriesName":"科技前沿"}\n```',
      })
    })
    const engine = new ComateEngine(runner)
    const inspected = await engine.inspect()
    expect(inspected.choices).toEqual([{ id: 'GLM-5.3-Flash', name: 'GLM-5.3-Flash' }])

    const cfg = defaultConfig()
    cfg.enabled = true
    cfg.engine = 'comate'
    cfg.comate = { modelId: 'GLM-5.3-Flash', platforms: ['baidu'], prompt: '写一篇科技热点报道' }
    const state = emptyState()
    const adapters: FactoryAdapters = {
      id: () => 'art-1',
      series: async () => [],
      ensureSeries: async name => ({ id: 's-1', name, description: '', requireHumanReview: true }),
      research: (c, s) => engine.research(c, s),
      collect: async () => [],
      generate: async () => ({ title: '', body: '', seriesName: '' }),
      publish: async () => ({ externalId: 'pub-1' }),
      save: async () => {},
    }
    await runFactory(cfg, state, adapters)
    expect(state.runs[0]?.status).toBe('COMPLETED')
    expect(state.articles[0]).toMatchObject({
      title: 'AI 算力与大模型演进',
      status: 'AWAITING_REVIEW',
      research: { engine: 'comate', simulated: false, original: false },
    })
    expect(state.articles[0]?.references[0]?.url).toContain('www.baidu.com')
  })
})
