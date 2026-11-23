<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { Alert as AAlert, Button as AButton, CheckboxGroup as ACheckboxGroup, Drawer as ADrawer, Form as AForm, FormItem as AFormItem, Input as AInput, Textarea as ATextarea, Select as ASelect, Switch as ASwitch, Space as ASpace, Divider as ADivider, Popconfirm as APopconfirm, message } from 'ant-design-vue'
import { automationDemoKey, useAutomationIndex } from '../stores/automation'
import { useFactoryStore } from '../stores/factory'
import { isMockMode } from '../api/mode'
import { serverRequest } from '../api/session'
import { useAuthStore } from '../stores/auth'
import SafeMarkdown from './SafeMarkdown.vue'
import AutomationConnections from './AutomationConnections.vue'
import { defaultConfig, dispatch, emptyState, runFactory, type FactoryAdapters, type FactoryConfig, type FactoryState, type OfficialPlatformId, type Series } from '../../apps/server/src/automation/engine'

const officialPlatformOptions: { value: OfficialPlatformId; label: string }[] = [
  { value: 'baidu', label: '百度热搜官网（top.baidu.com）' },
  { value: 'tencent', label: '腾讯新闻官网（news.qq.com）' },
  { value: 'weibo', label: '新浪微博热搜官网（weibo.com）' },
  { value: 'xiaohongshu', label: '小红书探索官网（xiaohongshu.com，未登录常受限）' },
]

const auth = useAuthStore()
const route = useRoute()
const index = useAutomationIndex()
const config = ref<FactoryConfig>(defaultConfig())
const state = ref<FactoryState>(emptyState())
const series = ref<Series[]>([])
const sources = ref('[]'), targets = ref('[]'), busy = ref(false), error = ref(''), notice = ref('')
const configOpen = ref(false)
const draft = ref<FactoryConfig>(defaultConfig())
const fields = ref<Record<string, string>>({})
const locked = computed(() => busy.value || remoteBusy.value || uncertain.value)
const seriesOptions = computed(() => series.value.map(s => ({ value: s.id, label: `${s.name} · ${s.requireHumanReview ? '需审核' : '免审核'}` })))
const draftSources = ref('[]'), draftTargets = ref('[]')
const sourceEditor = ref<InstanceType<typeof AutomationConnections>>()
const targetEditor = ref<InstanceType<typeof AutomationConnections>>()
const models = ref<{ id: string; name: string }[]>([])
const strataChoices = ref<{ id: string; name: string; nativeModelId: string; connectionId: string; remoteModelId: string }[]>([])
const strataSelection = ref('')
const comateChoices = ref<{ id: string; name: string }[]>([])
const demoNotice = ref('')
const footerError = ref('')
const footerSuccess = ref('')
const drawerContentRef = ref<HTMLElement>()
function scrollToNoticeOrError() {
  setTimeout(() => {
    const root = drawerContentRef.value?.closest('.ant-drawer-body')
    if (!root) return
    const firstErr = root.querySelector('.ant-form-item-has-error, .drawer-alert')
    if (firstErr) firstErr.scrollIntoView({ behavior: 'smooth', block: 'center' })
    else root.scrollTo({ top: 0, behavior: 'smooth' })
  }, 50)
}
async function inspectStrata() {
  const data = isMockMode ? { state: '模拟就绪', choices: [{ id: 'demo', name: 'Strata 模拟 Agent（无网络）', nativeModelId: 'demo', connectionId: '', remoteModelId: '' }] }
    : await serverRequest<{ state: string; choices: typeof strataChoices.value }>('/factory-automation/strata/inspect', 'POST', draft.value)
  strataChoices.value = data.choices
  notice.value = `Agent：${data.state}；发现 ${data.choices.length} 个模型。请选择后保存。`
}
async function inspectComate() {
  const data = isMockMode
    ? { state: '本机 Comate 模拟就绪', choices: [{ id: 'GLM-5.3-Flash', name: 'GLM-5.3-Flash（模拟）' }, { id: 'Kimi-K2.7-Code-内部', name: 'Kimi-K2.7-Code-内部（模拟）' }] }
    : await serverRequest<{ state: string; choices: { id: string; name: string }[] }>('/factory-automation/comate/inspect', 'POST', draft.value)
  comateChoices.value = data.choices
  if (draft.value.comate && !draft.value.comate.modelId && data.choices[0]) draft.value.comate.modelId = data.choices[0].id
  notice.value = `Comate：${data.state}；发现 ${data.choices.length} 个可用大模型。请选择后保存。`
}
function selectStrata() {
  const choice = strataChoices.value.find(c => c.id === strataSelection.value)
  if (choice && draft.value.strata) {
    draft.value.strata.nativeModelId = choice.nativeModelId
    draft.value.strata.connectionId = choice.connectionId
    draft.value.strata.remoteModelId = choice.remoteModelId
  }
}
const policyId = ref(''), confirmation = ref('')
const customName = ref(''), customDescription = ref('')
const storageKey = automationDemoKey
const remoteBusy = ref(false), uncertain = ref(false), recoverable = ref(false)
const visibleArticles = computed(() => typeof route.query.automationArticle === 'string'
  ? state.value.articles.filter(a => a.id === route.query.automationArticle) : state.value.articles)
type Snapshot = { config: FactoryConfig; state: FactoryState; series: Series[]; busy: boolean; recoverable: boolean }
let polling: ReturnType<typeof setInterval> | undefined
let pollingNow = false
function normalizedConfig(value: FactoryConfig): FactoryConfig {
  return {
    ...defaultConfig(),
    ...value,
    strata: { ...defaultConfig().strata!, ...value.strata },
    comate: { ...defaultConfig().comate!, ...value.comate, platforms: Array.isArray(value.comate?.platforms) ? [...value.comate.platforms] : [...defaultConfig().comate!.platforms] },
  }
}
// Real mode: until the saved config has been read, the form only holds local defaults.
// Saving them would silently replace the real config, so saving stays blocked until then.
const configLoaded = ref(isMockMode)
const unreadConfig = '尚未读取到已保存的配置。请点击“刷新运行结果”重试；读取成功前不能保存，以免覆盖现有配置。'
function resetDraft() {
  draft.value = normalizedConfig(JSON.parse(JSON.stringify(config.value)))
  fields.value = {}
  demoNotice.value = ''
  footerError.value = ''
  footerSuccess.value = ''
  strataChoices.value = []
  strataSelection.value = ''
  comateChoices.value = draft.value.comate?.modelId ? [{ id: draft.value.comate.modelId, name: draft.value.comate.modelId }] : []
  draftSources.value = sources.value
  draftTargets.value = targets.value
}
function openConfig() {
  if (busy.value || !auth.can('tasks.update')) return
  resetDraft()
  error.value = configLoaded.value ? '' : unreadConfig
  configOpen.value = true
}
defineExpose({ openConfig, locked })
function cancelConfig() {
  if (busy.value) return
  error.value = ''
  configOpen.value = false
}
function persist() {
  localStorage.setItem(storageKey, JSON.stringify({ config: config.value, state: state.value, series: series.value }))
  index.replace({ state: state.value, series: series.value })
}
async function refreshStatus() {
  const data = await serverRequest<Snapshot>('/factory-automation')
  state.value = data.state; series.value = data.series
  remoteBusy.value = data.busy; recoverable.value = data.recoverable
  uncertain.value = false
  index.replace(data)
  return data
}
async function mutation(path: string, body: unknown) {
  uncertain.value = true
  try {
    // A round can include ten 180s model calls. Polling continues while this response is pending.
    await serverRequest(path, 'POST', body, AbortSignal.timeout(2400000))
    await refreshStatus()
  } catch (cause) {
    uncertain.value = true
    notice.value = '请求结果尚未确认，正在读取后端状态；不会自动重提。确认空闲后才可启动新轮次。'
    try { await refreshStatus() } catch { /* Keep submission blocked until a successful status read. */ }
    throw cause
  }
}
const demo: FactoryAdapters = {
  research: async (cfg, rows) => {
    const isComate = cfg.engine === 'comate'
    return {
      title: isComate ? 'Comate 本机热点创作（模拟示例）' : 'Strata Agent 研究创作（模拟示例）',
      body: isComate
        ? `模拟流程：Comate CLI 状态检测 → 抓取 ${cfg.comate?.platforms.join(' / ') || '官网'} 热点 → 模型 ${cfg.comate?.modelId} 创作。\n\n这不是真实采集结果。${cfg.mode === 'original' ? '原创示例。' : '\n\n来源：https://example.invalid/comate-demo'}`
        : `模拟流程：status → 模型选择 → Plan Agent → ${cfg.mode === 'original' ? '原创' : 'web_search / web_fetch'} → 结构化文章 → 系列审核。\n\n这不是实际 Agent 研究结果，不构成实时热点依据。${cfg.mode === 'original' ? '原创示例。' : '\n\n来源：https://example.invalid/strata-demo'}`,
      seriesName: rows.find(s => s.id === cfg.seriesId)?.name ?? '城市生活',
      references: cfg.mode === 'original' ? [] : [{ title: '模拟来源', url: isComate ? 'https://example.invalid/comate-demo' : 'https://example.invalid/strata-demo', summary: '固定演示数据', publishedAt: 'unknown', retrievedAt: new Date().toISOString() }],
      original: cfg.mode === 'original', researchedAt: new Date().toISOString(), simulated: true,
    }
  },
  id: () => crypto.randomUUID(),
  series: async () => series.value,
  ensureSeries: async name => {
    const existing = series.value.find(s => s.name === name)
    if (existing) return existing
    const row = { id: crypto.randomUUID(), name, description: '本地模拟系列', requireHumanReview: true }
    series.value.push(row); persist(); return row
  },
  collect: async (source, query) => [{
    title: query ? `模拟检索：${query}` : '模拟热点：城市公共阅读空间',
    url: `https://example.invalid/demo/${encodeURIComponent(query || source.id)}`,
    summary: '本地固定演示资料，不是实际抓取的实时新闻。',
  }],
  generate: async (_model, prompt) => {
    const selected = series.value.find(s => s.id === config.value.seriesId)
    return {
      title: config.value.mode === 'original' ? `${selected?.name}：原创示例` : '公共阅读空间的价值（模拟文章）',
      body: `这是无网络、无模型调用的模拟生成。\n\n${selected?.description || '公共阅读空间为社区提供阅读交流场所。'}\n\n${config.value.mode === 'original' ? '原创示例，不声称实时热点。' : '来源为 example.invalid 演示资料，不能作为事实依据。'}\n\n已传入生成上下文 ${prompt.length} 字符。`,
      seriesName: selected?.name ?? '城市生活',
    }
  },
  publish: async (_target, _article, key) => ({ externalId: `demo:${key}`, simulated: true }),
  save: async () => { persist() },
}
async function load() {
  if (isMockMode) {
    const saved = localStorage.getItem(storageKey)
    if (saved) {
      const data = JSON.parse(saved)
      config.value = normalizedConfig(data.config); state.value = data.state; series.value = data.series
    }
    models.value = [{ id: 'demo-model', name: '本地模拟模型（无 AI 调用）' }]
    for (const row of useFactoryStore().db.series ?? []) if (!series.value.some(s => s.id === row.id))
      series.value.push({ id: row.id, name: row.name, description: row.description, requireHumanReview: true })
  } else {
    const data = await refreshStatus()
    config.value = normalizedConfig(data.config)
    if (data.busy) notice.value = '后端执行中或中断待核对；请刷新查看，勿重复启动。'
  }
  // Sync before requesting the model list: a failure there must not leave the saved sources/targets empty.
  sources.value = JSON.stringify(config.value.sources, null, 2)
  targets.value = JSON.stringify(config.value.targets, null, 2)
  index.replace({ state: state.value, series: series.value })
  if (isMockMode) return
  if (!configLoaded.value) {
    configLoaded.value = true
    // The drawer was opened on local defaults; show the config that was just read.
    if (configOpen.value) resetDraft()
  }
  models.value = await serverRequest<{ id: string; name: string }[]>('/models')
}
async function act(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true; error.value = ''; notice.value = ''
  try { await action() } catch (e) { error.value = e instanceof Error ? e.message : '操作失败' }
  finally { busy.value = false }
}
async function save() {
  fields.value = {}
  footerError.value = ''
  footerSuccess.value = ''
  if (!configLoaded.value) {
    footerError.value = unreadConfig
    message.error('尚未读取到已保存的配置，本次未保存')
    return
  }
  const sourcesValid = draft.value.engine === 'http' ? (sourceEditor.value?.validate() ?? true) : true
  const targetsValid = targetEditor.value?.validate() ?? true
  if (!sourcesValid || !targetsValid) {
    footerError.value = '请检查接入表单中的错误。'
    message.warning('请完善接入配置中的必填项')
    scrollToNoticeOrError()
    return
  }
  const next = normalizedConfig(JSON.parse(JSON.stringify(draft.value)))
  for (const [key, text] of [['sources', draftSources.value], ['targets', draftTargets.value]] as const) {
    if (key === 'sources' && (next.engine === 'strata' || next.engine === 'comate')) continue
    try {
      const value: unknown = JSON.parse(text)
      if (!Array.isArray(value)) throw new Error()
      next[key] = value
    } catch { 
      fields.value[key] = '请填写有效的 JSON 数组'
      footerError.value = `高级设置：${key} 配置格式无效。`
    }
  }
  if (next.enabled) {
    if (next.engine === 'strata') {
      try { const url = new URL(next.strata?.hostUrl || ''); if (!['http:', 'https:'].includes(url.protocol)) throw new Error() }
      catch { fields.value.host = '请填写有效的 HTTP 或 HTTPS Host 地址' }
      if (!next.strata?.nativeModelId && !(next.strata?.connectionId && next.strata?.remoteModelId)) fields.value.model = '请检测并选择 Strata 模型'
    } else if (next.engine === 'comate') {
      if (!next.comate?.modelId) fields.value.model = '请检测并选择 Comate 模型'
      if (next.mode !== 'original' && !next.comate?.platforms?.length) fields.value.platforms = '请至少勾选一个媒体官网平台'
    } else if (!next.modelId) fields.value.model = '请选择 AI 模型'
    if (next.mode !== 'hotspots' && !next.seriesId) fields.value.series = '请选择创作系列'
  }
  if (Object.keys(fields.value).length) {
    footerError.value = '配置校验未通过，请检查表单提示。'
    message.warning('配置校验未通过，请检查标红字段')
    scrollToNoticeOrError()
    return
  }
  try {
    if (!isMockMode) await serverRequest('/factory-automation/config', 'POST', next)
    else localStorage.setItem(storageKey, JSON.stringify({ config: next, state: state.value, series: series.value }))
    config.value = next
    sources.value = draftSources.value; targets.value = draftTargets.value
    notice.value = '配置已保存。'
    footerSuccess.value = '配置已保存。点击启动一轮后自动完成本轮流程；需审核的文章等待人工放行。'
    message.success('配置已成功保存')
    draft.value = normalizedConfig(JSON.parse(JSON.stringify(next)))
  } catch (e) {
    footerError.value = e instanceof Error ? e.message : '保存配置失败'
    message.error(footerError.value)
  }
}
async function run() {
  if (isMockMode) await runFactory(config.value, state.value, demo)
  else {
    await mutation('/factory-automation/run', {})
  }
}
async function review(id: string, approve: boolean) {
  if (isMockMode) {
    const article = state.value.articles.find(a => a.id === id)!
    if (article.status !== 'AWAITING_REVIEW') return
    article.status = approve ? 'APPROVED' : 'REJECTED'; article.reviewedAt = new Date().toISOString()
    persist(); await dispatch(article, state.value, demo)
  } else { await mutation(`/factory-automation/articles/${id}/review`, { approve }) }
}
async function policy(requireHumanReview: boolean) {
  fields.value = {}
  if (!policyId.value) fields.value.policy = '请选择系列'
  if (!requireHumanReview && confirmation.value !== '确认关闭文章人工审核') fields.value.confirmation = '请输入完整确认文字'
  if (Object.keys(fields.value).length) return
  if (isMockMode) {
    const row = series.value.find(s => s.id === policyId.value)!
    row.requireHumanReview = requireHumanReview; persist()
  } else {
    await serverRequest(`/factory-automation/series/${policyId.value}/policy`, 'POST', { requireHumanReview, confirmation: confirmation.value })
    await load()
  }
  confirmation.value = ''
  message.success(requireHumanReview ? '已启用该系列的文章人工审核' : '已关闭该系列的文章人工审核，仅影响之后生成的文章')
}
async function createSeries() {
  fields.value = {}
  if (!customName.value.trim()) fields.value.name = '请填写系列名称'
  if (!customDescription.value.trim()) fields.value.description = '请填写系列描述'
  if (Object.keys(fields.value).length) return
  if (isMockMode) {
    const row = await demo.ensureSeries(customName.value.trim())
    row.description = customDescription.value.trim(); draft.value.seriesId = row.id; persist()
  } else {
    const row = await serverRequest<Series>('/series', 'POST', { name: customName.value, description: customDescription.value, style: '事实与推断分开，保留引用' })
    await load(); draft.value.seriesId = row.id
  }
  customName.value = ''; customDescription.value = ''
  message.success('系列已创建并选入“自定义系列”，保存自动化配置后生效')
}
function demoConfig() {
  fields.value = {}
  error.value = ''
  draft.value.engine = 'http'
  draft.value.modelId = 'demo-model'
  draftSources.value = JSON.stringify([{ id: 'demo-source', name: '模拟热点/检索', baseUrl: 'https://example.invalid', path: '/sources', credentialRef: 'demo' }], null, 2)
  draftTargets.value = JSON.stringify([{ id: 'demo-target', name: '模拟发布平台', baseUrl: 'https://example.invalid', path: '/publish', credentialRef: 'demo', account: 'demo-account' }], null, 2)
  demoNotice.value = '已填入 HTTP 演示草稿：模拟文字模型、1 个资料来源和 1 个模拟发布目标。尚未保存，也不会启动生产。请检查下方配置，开启文章自动化并保存后，再点击“启动一轮”。'
}
function strataDemoConfig() {
  demoConfig()
  draft.value.engine = 'strata'
  draft.value.strata = { ...defaultConfig().strata!, hostUrl: 'http://127.0.0.1:3001', nativeModelId: 'demo', platforms: '公共阅读平台（模拟）', prompt: '研究社区阅读空间，生成图文文章' }
  strataChoices.value = [{ id: 'demo', name: 'Strata 模拟 Agent（无网络）', nativeModelId: 'demo', connectionId: '', remoteModelId: '' }]
  strataSelection.value = 'demo'
  demoNotice.value = '已填入 Strata 模拟草稿：Host 示例、模拟模型、研究平台、创作要求和 1 个模拟发布目标。尚未保存，不会连接真实 Strata。请检查下方配置，开启文章自动化并保存后，再点击“启动一轮”。'
}
function comateDemoConfig() {
  demoConfig()
  draft.value.engine = 'comate'
  draft.value.comate = {
    modelId: 'GLM-5.3-Flash',
    platforms: ['baidu', 'tencent'],
    prompt: '聚焦今日热点科技与社会话题，撰写深度评论文章',
  }
  comateChoices.value = [{ id: 'GLM-5.3-Flash', name: 'GLM-5.3-Flash（模拟）' }]
  demoNotice.value = '已填入 Comate 本机模拟草稿：选定了热点模型、两个媒体官网来源和创作要求。尚未保存，不会连接真实 Comate。请检查下方配置，开启文章自动化并保存后，再点击“启动一轮”。'
}
onMounted(() => {
  void act(load)
  if (!isMockMode) polling = setInterval(async () => {
    if (pollingNow || !(remoteBusy.value || uncertain.value)) return
    pollingNow = true
    try { await refreshStatus() } catch { uncertain.value = true }
    finally { pollingNow = false }
  }, 3000)
})
onUnmounted(() => { if (polling) clearInterval(polling) })
</script>

<template>
  <section v-if="route.query.automationArticle" class="panel automation-panel">
    <h2>自动化文章审核详情</h2>
    <p>{{ isMockMode ? 'Mock 演示：资料、生成和发布均为本地模拟，无凭据、无网络调用。' : '真实模式：后端鉴权、数据库持久化；需部署新版数据结构后使用。' }}</p>
    <p>一次点击后自动完成本轮的采集、生成、归系列与发布；需要审核时停在人工审核。不会定时或无人值守启动，视频审核规则不变。</p>
    <p v-if="remoteBusy || uncertain" role="status">后端执行中或请求结果待确认，正在轮询；禁止重复提交。中断锁一小时无状态进展后可显式释放，未知发布不会重发。</p>
    <a-button v-if="recoverable && auth.can('tasks.update')" :disabled="busy" @click="act(async () => { await serverRequest('/factory-automation/recover', 'POST', {}); await load() })">释放中断锁（不重发文章）</a-button>
    <a-alert v-if="error" type="error" :message="error" show-icon />
    <a-alert v-if="notice" type="info" :message="notice" />
    <router-link to="/hot-topics">返回系列与自动化工作台</router-link>
    <p v-if="!busy && !visibleArticles.length">文章不存在或不属于当前用户。</p>
    <article v-for="article in visibleArticles" :id="`automation-${article.id}`" :key="article.id" class="panel">
      <h3>{{ article.title }}</h3>
      <p>{{ article.series.name }} · {{ article.mode }} · {{ article.status }} · 审核快照：{{ article.series.requireHumanReview ? '需人工审核' : '免人工审核' }}</p>
      <SafeMarkdown :source="article.body" />
      <p v-if="article.research">{{ article.research.engine === 'comate' ? 'Comate 本机' : 'Strata' }} {{ article.research.simulated ? '模拟' : 'Agent' }} · {{ article.research.original ? '原创，无实时资料' : '联网研究' }} · {{ article.research.researchedAt }}</p>
      <p v-for="source in article.references" :key="source.url">来源：{{ source.title }} — {{ source.url }} · 发布时间：{{ source.publishedAt || '未知' }} · 检索时间：{{ source.retrievedAt || '未记录' }}</p>
      <p v-if="!article.deliveries.length">NOT_CONFIGURED：未配置任何发布目标</p>
      <ul><li v-for="delivery in article.deliveries" :key="delivery.key">{{ delivery.target.name }} / {{ delivery.target.account || '未配置账号' }}：{{ delivery.status }} {{ delivery.externalId || '' }} {{ delivery.url || '' }}</li></ul>
      <template v-if="article.status === 'AWAITING_REVIEW' && auth.can('tasks.update')">
        <a-popconfirm title="确认审核通过并向配置目标发布？" :disabled="locked" @confirm="act(() => review(article.id, true))">
          <a-button :disabled="locked">审核通过并发布</a-button>
        </a-popconfirm>
        <a-button :disabled="locked" @click="act(() => review(article.id, false))">拒绝发布</a-button>
      </template>
    </article>
  </section>
      <a-drawer v-else :open="configOpen" title="文章自动化工作台" width="min(720px, 100vw)" :closable="!busy" :mask-closable="!busy" :keyboard="!busy" @close="cancelConfig">
      <div ref="drawerContentRef" class="workbench-content">
      <p>{{ isMockMode ? 'Mock 演示：资料、生成和发布均为本地模拟，无网络调用。' : '真实模式：使用后端服务生产并保存文章。' }}</p>
      <p>手动启动一轮完成研究、生成与归系列；需审核的文章等待人工放行。</p>
      <p v-if="busy || remoteBusy || uncertain" role="status">正在处理或核对运行结果，请勿重复启动。</p>
      <a-button v-if="recoverable && auth.can('tasks.update')" :disabled="busy" @click="act(async () => { await serverRequest('/factory-automation/recover', 'POST', {}); await load() })">释放中断锁（不重发文章）</a-button>
      <a-space wrap>
        <a-button :disabled="locked || !config.enabled || !auth.can('tasks.create') || !auth.can('tasks.update')" @click="act(run)">启动一轮</a-button>
        <a-button :disabled="busy" @click="act(load)">刷新运行结果</a-button>
      </a-space>
      <p>已保存配置：{{ config.enabled ? '已启用' : '未启用' }} · {{ config.engine === 'strata' ? 'Strata Agent' : config.engine === 'comate' ? 'Comate 本机引擎' : 'HTTP 来源 + 文字模型' }}。启动一轮使用已保存配置。</p>
      <a-divider>运行记录</a-divider>
      <p v-if="!state.runs.length">暂无运行记录</p>
      <ul><li v-for="r in state.runs" :key="r.id">{{ r.createdAt }} · {{ r.status }} · {{ r.message }}</li></ul>
      <p>生成的文章请关闭工作台后，从对应系列进入文章列表查看或审核。</p>
      <a-divider>生产配置</a-divider>
        <a-alert v-if="error" type="error" :message="error" show-icon class="drawer-alert" />
        <a-alert v-if="notice" type="info" :message="notice" class="drawer-alert" />
        <a-form layout="vertical" :disabled="locked || !auth.can('tasks.update')">
          <div v-if="isMockMode" class="demo-presets">
            <p>快速填入演示草稿（会覆盖对应模型和接入配置，保存后生效）</p>
            <a-space wrap>
              <a-button @click="demoConfig">填入无凭据演示配置</a-button>
              <a-button @click="strataDemoConfig">填入 Strata 模拟流程</a-button>
              <a-button @click="comateDemoConfig">填入 Comate 模拟流程</a-button>
            </a-space>
            <a-alert v-if="demoNotice" type="success" show-icon :message="demoNotice" role="status" />
          </div>
          <a-form-item label="显式启用文章自动化" tooltip="由你决定是否允许启动生产。开启并保存后仍需手动点击“启动一轮”，不会定时运行。"><a-switch v-model:checked="draft.enabled" aria-label="显式启用文章自动化" /></a-form-item>
          <a-form-item label="研究创作引擎" tooltip="部署了 Strata Agent 时选择 Strata；本机安装了 Comate 且登录后选择 Comate；有已授权的资料接口和文字模型时选择 HTTP。"><a-select v-model:value="draft.engine" aria-label="研究创作引擎" :options="[{ value: 'http', label: 'HTTP 来源 + 文字模型（兼容）' }, { value: 'strata', label: 'Strata Agent（Plan 只读研究创作）' }, { value: 'comate', label: 'Comate 本机引擎（官网热点直连 + 强逻辑模型）' }]" /></a-form-item>
          <template v-if="draft.engine === 'strata' && draft.strata">
            <p>填写 Strata Host 根地址，不是模型 /v1。每轮使用 Plan 进行只读研究创作。</p>
            <a-form-item label="Strata Host 地址" tooltip="Strata 管理服务的根地址，向部署管理员获取。填写服务端可访问的地址，不是模型 /v1 地址；127.0.0.1 指后端所在机器。" :validate-status="fields.host ? 'error' : undefined" :help="fields.host"><a-input v-model:value="draft.strata.hostUrl" aria-label="Strata Host 地址" placeholder="http://127.0.0.1:端口" /></a-form-item>
            <a-form-item label="网关凭据引用（同机可留空）" tooltip="受认证网关保护时，向管理员索取后端配置的凭据引用名称，不填写密钥。同机直连且无网关认证时留空。"><a-input v-model:value="draft.strata.credentialRef" /></a-form-item>
            <a-form-item><a-button :loading="busy" @click="act(inspectStrata)">检测 Agent 并读取实际模型</a-button></a-form-item>
            <a-form-item label="Strata 模型 / 实例" tooltip="先填写 Host 地址并点击检测，再从服务返回的模型中选择。无需手填模型 ID；列表为空时请管理员在 Strata 中配置模型。" :validate-status="fields.model ? 'error' : undefined" :help="fields.model">
              <a-select v-model:value="strataSelection" aria-label="Strata 模型 / 实例" :options="strataChoices.map(m => ({ value: m.id, label: m.name }))" @change="selectStrata" />
              <p class="model-selection-note">当前选择：{{ draft.strata.nativeModelId || draft.strata.remoteModelId || '未选择' }}</p>
            </a-form-item>
            <a-form-item label="研究平台" tooltip="填写希望研究的平台或媒体名称，例如“百度、科技媒体”，由你按选题决定。这不是登录授权，也不保证能访问平台全部内容。"><a-input v-model:value="draft.strata.platforms" placeholder="例如：百度、科技媒体" /></a-form-item>
            <a-form-item label="来源域名范围" tooltip="限制引用来源的网站域名。从可信网站网址获取，例如 example.com；多个用逗号分隔，不带 https:// 或网页路径。留空表示不限域名。"><a-input v-model:value="draft.strata.domains" placeholder="逗号分隔，留空不限域名" /></a-form-item>
            <a-form-item label="研究与创作要求" tooltip="由你描述主题、目标读者、时间范围、文章风格和引用要求。例如“研究近期社区阅读趋势，为家长写科普文章，注明来源”。"><a-textarea v-model:value="draft.strata.prompt" :maxlength="4000" :rows="4" /></a-form-item>
          </template>
          <template v-else-if="draft.engine === 'comate' && draft.comate">
            <a-form-item><a-button :loading="busy" @click="act(inspectComate)">检测本机 Comate 模型</a-button></a-form-item>
            <a-form-item label="Comate 大模型" tooltip="必须已在终端登录 zulu，且列表返回模型名称。" :validate-status="fields.model ? 'error' : undefined" :help="fields.model"><a-select v-model:value="draft.comate.modelId" aria-label="Comate 大模型" :options="comateChoices.map(m => ({ value: m.id, label: m.name }))" /></a-form-item>
            <a-form-item label="采集官网平台" tooltip="勾选希望直接读取热点榜单的媒体官网。" :validate-status="fields.platforms ? 'error' : undefined" :help="fields.platforms"><a-checkbox-group v-model:value="draft.comate.platforms" :options="officialPlatformOptions" /></a-form-item>
            <a-form-item label="研究主题要求" tooltip="描述文章主题、风格和重点关注。引擎将基于所选媒体的实时热点生成内容。"><a-textarea v-model:value="draft.comate.prompt" :maxlength="4000" :rows="4" /></a-form-item>
          </template>
          <a-form-item v-else label="AI 模型" tooltip="从系统已登记的文字模型中选择。没有可选项时，到“AI 服务配置”和“AI 模型”配置，或联系管理员。" :validate-status="fields.model ? 'error' : undefined" :help="fields.model"><a-select v-model:value="draft.modelId" aria-label="AI 模型" :options="models.map(m => ({ value: m.id, label: m.name }))" /></a-form-item>
          <a-form-item label="生产方式" tooltip="按创作目的选择：热点自动寻找选题并分类；系列检索依据系列主题研究；原创依据系列描述创作，不检索实时资料。"><a-select v-model:value="draft.mode" aria-label="生产方式" :options="[{ value: 'hotspots', label: '获取热点 → 分类 → 生成文章' }, { value: 'research', label: '按系列检索资料 → 生成文章' }, { value: 'original', label: '按系列原创（无实时检索）' }]" /></a-form-item>
          <a-form-item label="自定义系列" tooltip="从已有内容系列中选择，也可在下方创建。系列检索和原创必须选择；热点可自动匹配或创建系列。系列的名称和描述用于指导创作。" :validate-status="fields.series ? 'error' : undefined" :help="fields.series"><a-select v-model:value="draft.seriesId" aria-label="自定义系列" :options="[{ value: '', label: '自动匹配 / 自动创建（热点模式）' }, ...seriesOptions]" /></a-form-item>
          <a-divider>来源与发布接入</a-divider>
          <p v-if="draft.engine === 'strata'">Strata 使用上方研究平台与域名，无需采集 API，也不会获得发布权限。</p>
          <p v-else-if="draft.engine === 'comate'">Comate 本机引擎直接采集上方勾选的媒体官网热点并调用本机登录模型，无需采集 API，也不会获得发布权限。</p>
          <AutomationConnections v-else ref="sourceEditor" v-model="draftSources" :key="`sources-${configOpen}`" />
          <AutomationConnections ref="targetEditor" v-model="draftTargets" publishing :key="`targets-${configOpen}`" />
        </a-form>
        <a-divider>自定义系列与文章发布审核</a-divider>
        <p>以下操作单独生效，取消抽屉不会撤销已创建的系列或已修改的审核策略。</p>
        <a-form layout="vertical" :disabled="locked || !auth.can('tasks.create')">
          <a-form-item label="系列名称" tooltip="由你为内容分类命名，例如“亲子阅读”。创建后可在自定义系列中选择，新系列默认需要人工审核。" :validate-status="fields.name ? 'error' : undefined" :help="fields.name"><a-input v-model:value="customName" aria-label="系列名称" :maxlength="100" /></a-form-item>
          <a-form-item label="系列描述" tooltip="由你填写系列主题、目标读者和内容边界。模型会据此检索或创作，例如“面向家长的儿童阅读方法与书籍介绍”。" :validate-status="fields.description ? 'error' : undefined" :help="fields.description"><a-textarea v-model:value="customDescription" aria-label="系列描述" :maxlength="4000" :rows="3" /></a-form-item>
          <a-button @click="act(createSeries)">创建系列（默认需要审核）</a-button>
        </a-form>
        <a-divider />
        <a-form layout="vertical" :disabled="locked || !auth.can('tasks.update')">
          <a-form-item label="修改审核策略" tooltip="选择要修改的已有系列。策略只影响未来生成的文章；关闭审核后，有发布目标的新文章可能直接发布。" :validate-status="fields.policy ? 'error' : undefined" :help="fields.policy"><a-select v-model:value="policyId" aria-label="修改审核策略" :options="seriesOptions" /></a-form-item>
          <p>策略仅影响之后生成的文章。关闭后，新文章会自动向配置目标发布。</p>
          <a-form-item label="关闭审核确认文字" tooltip="这不是密码。决定关闭审核时，手动输入“确认关闭文章人工审核”进行二次确认；启用审核无需填写。" :validate-status="fields.confirmation ? 'error' : undefined" :help="fields.confirmation"><a-input v-model:value="confirmation" aria-label="关闭审核确认文字" placeholder="确认关闭文章人工审核" /></a-form-item>
          <a-space wrap>
            <a-button danger @click="act(() => policy(false))">确认关闭文章人工审核</a-button>
            <a-button @click="act(() => policy(true))">启用文章人工审核</a-button>
          </a-space>
        </a-form>
      </div>
        <template #footer>
          <div class="workbench-footer-wrap">
            <a-alert v-if="footerError" type="error" :message="footerError" show-icon class="footer-alert" role="alert" />
            <a-alert v-else-if="footerSuccess" type="success" :message="footerSuccess" show-icon class="footer-alert" role="status" />
            <a-space wrap class="workbench-footer">
              <a-button :disabled="busy" @click="cancelConfig">取消</a-button>
              <a-button type="primary" :loading="busy" :disabled="locked || !auth.can('tasks.update')" @click="act(save)">保存自动化配置</a-button>
            </a-space>
          </div>
        </template>
      </a-drawer>
</template>

<style scoped>
.automation-panel { display: grid; gap: 12px; min-width: 0; overflow-wrap: anywhere; }
.drawer-alert { margin-bottom: 16px; }
.demo-presets { display: grid; gap: 12px; padding: 16px; margin-bottom: 24px; border: 1px solid var(--line); border-radius: 8px; background: #fafaff; }
.workbench-content { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; min-width: 0; line-height: 1.7; overflow-wrap: anywhere; }
.workbench-content > * { min-width: 0; max-width: 100%; }
.workbench-content p { margin: 0; }
.workbench-content ul { margin: 0; padding-left: 20px; }
.workbench-content li + li { margin-top: 8px; }
.workbench-content :deep(.ant-divider) { margin: 8px 0; }
.workbench-content :deep(.ant-divider-inner-text) { flex-shrink: 0; white-space: nowrap; overflow-wrap: normal; }
.workbench-content :deep(.ant-form) { display: block; min-width: 0; }
.workbench-content :deep(.ant-form-item) { margin-bottom: 24px; min-width: 0; }
.workbench-content :deep(.ant-form-item-row) { flex-direction: column; }
.workbench-content :deep(.ant-form-item-label) { padding-bottom: 8px; white-space: normal; text-align: start; }
.workbench-content :deep(.ant-form-item-label > label) { height: auto; line-height: 1.6; white-space: normal; }
.workbench-content :deep(.ant-form-item-control) { width: 100%; min-width: 0; }
.workbench-content :deep(.ant-select) { width: 100%; min-width: 0; }
.workbench-content :deep(.ant-form p) { margin-bottom: 16px; }
.workbench-content :deep(.ant-form .model-selection-note) { margin: 8px 0 0; color: var(--muted); }
.workbench-content :deep(.ant-space) { max-width: 100%; }
.workbench-content :deep(.ant-space-item) { min-width: 0; max-width: 100%; }
.workbench-content :deep(.ant-btn), .workbench-footer :deep(.ant-btn) { height: auto; min-height: 32px; white-space: normal; overflow-wrap: anywhere; }
.workbench-footer-wrap { display: grid; gap: 10px; width: 100%; }
.footer-alert { text-align: start; }
.workbench-footer { display: flex; justify-content: flex-end; width: 100%; }
</style>
