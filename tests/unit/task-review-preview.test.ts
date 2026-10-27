import { createSSRApp } from 'vue'
import { readFileSync } from 'node:fs'
import { renderToString } from 'vue/server-renderer'
import { createPinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import TaskReviewPreview from '../../src/components/TaskReviewPreview.vue'
import TaskAssetsPanel from '../../src/components/TaskAssetsPanel.vue'
import RealStageEvaluation from '../../src/components/RealStageEvaluation.vue'
import { createTask } from '../../src/services/seed'
import SeriesPage from '../../src/pages/series/SeriesPage.vue'
import { useAuthStore } from '../../src/stores/auth'
import type { ReviewFeedback } from '../../src/types'
import { useFactoryStore } from '../../src/stores/factory'
import { createMockApi } from '../../src/services/mock'
import { aiErrorMessage, assetBlob, clearToken, setToken, unwrap } from '../../src/api/session'

const previewSource = readFileSync(new URL('../../src/components/TaskReviewPreview.vue', import.meta.url), 'utf8')

afterEach(() => {
  vi.unstubAllGlobals()
  clearToken()
})

describe('saved review material', () => {
  it('keeps the preview component focused on saved video/article content', () => {
    expect(previewSource).not.toContain('ReviewFeedbackPanel')
    expect(previewSource).not.toContain('QualityRadar')
    expect(previewSource).not.toContain('故事脚本与评分')
    expect(previewSource).not.toContain('执行输出')
    expect(previewSource).not.toContain('showReview')
    for (const forbidden of ['registered-media', 'asset-card', 'execution-material', 'task-delivery', 'downloadPackage', '执行产物'])
      expect(previewSource).not.toContain(forbidden)
    expect(previewSource).not.toContain("'delivery'")
  })

  it.each(['video', 'article'] as const)('separates %s preview from registered assets and gated delivery', async kind => {
    const pinia = createPinia()
    const store = useFactoryStore(pinia)
    const task = createTask({ title: '独立模块', theme: '正文', type: '短剧', ratio: '1:1', duration: 30, platform: '本地', style: '写实', characters: '', modelId: '', workflowId: '', scenario: 'normal' })
    task.kind = kind
    task.approved = true
    task.status = 'SUCCESS'
    store.db.articles = [{
      id: 'article-test', taskId: task.id, topicId: '', title: '已保存标题', body: '已保存正文',
      outline: '', platform: '本地', status: 'approved', safety: [], updatedAt: '',
    }]
    const asset = {
      id: 'asset-direct', taskId: task.id, name: '资产材料.txt', type: '文章' as const,
      content: '独立执行产物内容', url: '', cover: '', tags: [], model: '', createdAt: '',
    }
    store.db.executions = [{
      id: 'execution-test', taskId: task.id, pipelineId: '', stageId: '', provider: 'ComfyUI',
      workflowId: '', workflowVersion: '', status: 'SUCCESS', attempt: 1, traceId: '',
      startedAt: '', input: '', output: '执行历史输出', logs: [],
    }]
    store.db.assets = [
      asset,
      { ...asset, id: 'asset-linked', taskId: '', executionId: 'execution-test', name: '执行关联材料.txt' },
      { ...asset, id: 'asset-other', taskId: 'other-task', executionId: 'execution-test', name: '其他任务材料.txt' },
    ]
    async function render(component: typeof TaskReviewPreview | typeof TaskAssetsPanel, props = {}) {
      const app = createSSRApp(component, { task, ...props }).use(pinia)
      app.component('RouterLink', { template: '<span><slot /></span>' })
      app.component('AButton', { template: '<button><slot /></button>' })
      return renderToString(app)
    }
    try {
      for (const displayMode of ['full', 'core']) {
        const html = await render(TaskReviewPreview, { displayMode })
        expect(html).toContain(kind === 'article' ? '已保存正文' : 'video-review-preview')
        for (const forbidden of ['task-assets-panel', 'registered-media', '执行历史输出', '独立执行产物内容', 'feedback-panel', '人工通过', 'task-delivery'])
          expect(html).not.toContain(forbidden)
      }
      const html = await render(TaskAssetsPanel)
      expect(html).toContain('task-delivery')
      expect(html).toContain('资产材料.txt')
      expect(html).toContain('执行关联材料.txt')
      expect(html).not.toContain('其他任务材料.txt')
      expect(html).toContain('独立执行产物内容')
      expect(html).not.toContain('feedback-panel')
      expect(html).toContain(kind === 'article' ? '下载 Markdown' : '下载 Mock 示例视频')
      expect(await render(TaskAssetsPanel, { dirty: true })).not.toContain('data-testid="task-delivery"')
      const deliveryOnly = await render(TaskAssetsPanel, { deliveryOnly: true })
      expect(deliveryOnly).toContain('task-delivery')
      expect(deliveryOnly).not.toContain('registered-media')
      task.approved = false
      expect(await render(TaskAssetsPanel)).not.toContain('data-testid="task-delivery"')
      task.approved = true
      task.status = 'REVIEWING'
      expect(await render(TaskAssetsPanel)).not.toContain('data-testid="task-delivery"')
    } finally { store.dispose() }
  })

  it('评审缺执行权限仍可保存材料，并解释禁用原因', async () => {
    const pinia = createPinia()
    const auth = useAuthStore(pinia)
    vi.spyOn(auth, 'can').mockImplementation(permission => permission === 'tasks.update')
    const task = createTask({ title: '故事', theme: '回家', type: '短剧', ratio: '1:1', duration: 30, platform: '本地', style: '写实', characters: '', modelId: '', workflowId: '', scenario: 'normal' })
    task.script = '已保存故事'
    const app = createSSRApp(RealStageEvaluation, { task }).use(pinia)
    for (const name of ['ASpace', 'AForm', 'AFormItem', 'ATextarea', 'ASelect'])
      app.component(name, { template: '<div><slot /></div>' })
    app.component('AAlert', { props: ['message'], template: '<p>{{ message }}</p>' })
    app.component('AButton', { props: ['disabled'], template: '<button :disabled="disabled"><slot /></button>' })
    try {
      const html = (await renderToString(app)).replace(/<!--[\s\S]*?-->/g, '')
      expect(html).toContain('缺少 executions.create')
      expect(html).toContain('<button>保存评估材料并使旧评分失效</button>')
      expect(html).toMatch(/<button disabled[^>]*>评估已保存内容<\/button>/)
    } finally { useFactoryStore(pinia).dispose() }
  })
  it('能力未知和 busy 返回可操作的中文错误，保留错误码', async () => {
    expect(aiErrorMessage('OLLAMA_CAPABILITIES_UNCONFIRMED_UPGRADE_REQUIRED', '')).toContain('请升级 Ollama')
    await expect(unwrap(new Response(JSON.stringify({ error: { code: 'QUALITY_BUSY', message: 'QUALITY_BUSY' } }), { status: 409 })))
      .rejects.toMatchObject({ code: 'QUALITY_BUSY', message: '当前服务进程正在评审其他内容，本次请求未执行，请稍后手动重试。' })
  })
  it.each([true, false])('renders series/kind summaries and permission-gated controls (editable=%s)', async editable => {
    const pinia = createPinia()
    const store = useFactoryStore(pinia)
    const auth = useAuthStore(pinia)
    vi.spyOn(auth, 'can').mockImplementation(permission => permission === 'tasks.update' && editable)
    store.db.series = [{ id: 'series-a', name: '系列甲', description: '背景', style: '客观', createdAt: '', updatedAt: '' }]
    const row: ReviewFeedback = {
      id: 'f1', taskId: 'source/one', seriesId: 'series-a', kind: 'video',
      category: 'accuracy', severity: 'major', status: 'open', summary: '统一核实日期',
      detail: '日期有误', correction: '核对日期', createdAt: '', updatedAt: '', appliedCount: 2,
    }
    store.db.feedback = [row, { ...row, id: 'f2', taskId: 'source-two', appliedCount: 3 },
      { ...row, id: 'f3', kind: 'article', summary: '文章独立摘要', status: 'resolved' },
      { ...row, id: 'f4', seriesId: null, summary: '通用摘要', status: 'archived' }]
    const app = createSSRApp(SeriesPage)
    app.use(pinia)
    for (const name of ['ACard', 'ASpace', 'ATag', 'AButton', 'ATextarea', 'AInput', 'AEmpty', 'AAlert'])
      app.component(name, { template: '<div><slot /></div>' })
    app.component('APopconfirm', {
      props: ['title', 'description'],
      template: '<div class="confirm-boundary" :data-title="title" :data-description="description"><slot /></div>',
    })
    app.component('AModal', { template: '<div />' })
    app.component('ATable', {
      props: ['dataSource', 'columns'],
      template: '<div v-for="record in dataSource" :key="record.key"><div v-for="column in columns" :key="column.dataIndex"><slot name="bodyCell" :record="record" :column="column" /></div><slot name="expandedRowRender" :record="record" /></div>',
    })
    app.component('RouterLink', { props: ['to'], template: '<a :href="to"><slot /></a>' })
    try {
      const html = await renderToString(app)
      expect(html).toContain('系列问题汇总')
      expect(html).toContain('视频')
      expect(html).toContain('图文')
      expect(html).toContain('已应用 2 次')
      expect(html).toContain('已应用 3 次')
      expect(html).toContain('/tasks/source%2Fone')
      expect(html).toContain('文章独立摘要')
      expect(html).toContain('通用摘要')
      expect(html.includes('保存摘要')).toBe(editable)
      expect(html.includes('标记已解决')).toBe(editable)
      expect(html.includes('重新启用')).toBe(editable)
      if (editable) {
        expect(html).toContain('确认归档这条反馈？')
        expect(html).toContain('确认重新启用这条反馈？')
        expect(html).toContain('确认将这条反馈标记为已解决？')
      }
    } finally { store.dispose() }
  })
  it('uses the full persisted linked article, escapes HTML, and invalidates changed reviews', async () => {
    const data = new Map<string, string>()
    let time = Date.now()
    const api = createMockApi({
      storage: {
        getItem: (key) => data.get(key) ?? null,
        setItem: (key, value) => {
          data.set(key, value)
        },
      },
      clock: () => time,
    })
    api.saveSettings({ ...api.getDb().settings, stageDuration: 10 })
    const article = api.createArticle(api.getDb().topics[0]!.id)
    for (let i = 0; i < 15; i++) {
      time += 10
      api.tick()
    }
    const before = api.getDb().tasks.find((t) => t.id === article.taskId)!
    expect(before.status).toBe('REVIEWING')
    expect(before.quality).not.toBeNull()
    article.title = 'Saved full title'
    article.body = `<script>alert(1)</script>\n\n${'Complete paragraph.\n\n'.repeat(300)}END OF ARTICLE`
    api.saveArticle(article)
    const db = api.getDb()
    const task = db.tasks.find((t) => t.id === article.taskId)!
    expect(task.quality).toBeNull()
    expect(task.approved).toBe(false)
    expect(task.status).toBe('WAITING')
    expect(
      db.articles.find((a) => a.id === article.id)?.safety.every((check) => check.status === '待核实'),
    ).toBe(true)
    task.script = 'STALE MOCK SCRIPT MUST NOT APPEAR'
    const pinia = createPinia()
    const store = useFactoryStore(pinia)
    store.db = db
    const app = createSSRApp(TaskReviewPreview, { task, dirty: true })
    app.use(pinia)
    app.component('RouterLink', { template: '<span><slot /></span>' })
    app.component('AButton', { template: '<button><slot /></button>' })
    const html = await renderToString(app)
    expect(html).toMatch(/class="[^"]*\bpanel\b[^"]*\breview-preview\b[^"]*"/)
    expect(html).toContain('aria-labelledby="review-heading"')
    expect(html).toContain('id="review-heading"')
    expect(html).toContain(article.title)
    expect(html).toContain('END OF ARTICLE')
    expect(html.match(/Complete paragraph/g)).toHaveLength(300)
    expect(html).toContain('&lt;script&gt;')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('STALE MOCK SCRIPT')
    expect(html).toContain('有未保存修改')
    expect(html).toContain('纯文字文章无需配图')
    store.dispose()
  })
  it('fetches actual asset bytes only through same-origin bearer with redirects rejected', async () => {
    setToken('test-token')
    const fetcher = vi
      .fn()
      .mockResolvedValue(new Response('actual bytes', { headers: { 'Content-Type': 'video/mp4' } }))
    vi.stubGlobal('fetch', fetcher)
    const blob = await assetBlob('asset/with?special')
    expect(blob.type).toBe('video/mp4')
    expect(await blob.text()).toBe('actual bytes')
    const [path, init] = fetcher.mock.calls[0]!
    expect(path).toBe('/api/assets/asset%2Fwith%3Fspecial/content')
    expect(init.credentials).toBe('same-origin')
    expect(init.redirect).toBe('error')
    expect(init.headers.get('Authorization')).toBe('Bearer test-token')
  })
})
