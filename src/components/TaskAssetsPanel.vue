<script setup lang="ts">
/* global Blob, URL, document, navigator, window */
import { computed, ref } from 'vue'
import { message } from 'ant-design-vue'
import MarkdownIt from 'markdown-it'
import type { VideoTask } from '../types'
import { useFactoryStore } from '../stores/factory'
import { isMockMode } from '../api/mode'
import { assetBlob } from '../api/session'
import AuthorizedAsset from './AuthorizedAsset.vue'
import SafeMarkdown from './SafeMarkdown.vue'
import JsonCode from './JsonCode.vue'

const props = defineProps<{
  task: VideoTask
  dirty?: boolean
  deliveryOnly?: boolean
}>()
const store = useFactoryStore()
// Include only registered assets linked directly to this task or through its execution.
const assets = computed(() => store.db.assets.filter(asset =>
  asset.taskId === props.task.id ||
  (!asset.taskId && !!asset.executionId &&
    store.db.executions?.some(run => run.id === asset.executionId && run.taskId === props.task.id)),
))
const article = computed(() => store.db.articles.find(article => article.taskId === props.task.id))
const primaryVideoAsset = computed(() => assets.value.find(asset => asset.type === '视频'))
const deliverableReady = computed(() => props.task.approved && props.task.status === 'SUCCESS' && !props.dirty)
const downloading = ref(false)
const subtitle = computed(() => {
  const stage = props.task.stages.find(item => item.key === 'SUBTITLE')
  return stage?.status === 'success' && stage.output.includes('-->') ? stage.output : ''
})
function isJson(value: string) {
  try {
    JSON.parse(value)
    return true
  } catch {
    return false
  }
}
function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
async function downloadAsset(asset: { id: string; name: string }) {
  if (!deliverableReady.value || downloading.value) return
  downloading.value = true
  try {
    saveBlob(await assetBlob(asset.id), asset.name || asset.id)
    message.success('资产下载已开始')
  } catch (error) {
    message.error(error instanceof Error ? error.message : '资产下载失败')
  } finally {
    downloading.value = false
  }
}
function downloadMockVideo() {
  if (!deliverableReady.value || !isMockMode) return
  const anchor = document.createElement('a')
  anchor.href = '/mock-assets/f2f33158052b4d898f47826dcd166892.mp4'
  anchor.download = 'f2f33158052b4d898f47826dcd166892.mp4'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  message.info('已开始下载项目内 Mock 示例视频；该文件不是当前任务生成结果')
}
function downloadText(content: string, filename: string, type: string) {
  if (!deliverableReady.value) return
  saveBlob(new Blob([content], { type }), filename)
  message.success('文件下载已开始')
}
async function copyText(content: string, label: string) {
  if (!deliverableReady.value) return
  try {
    await navigator.clipboard.writeText(content)
    message.success(`${label}已复制`)
  } catch {
    message.error(`无法复制${label}，请手动选择文本复制`)
  }
}
function articleMarkdown() {
  if (!article.value) return ''
  return `# ${article.value.title}\n\n${article.value.body}\n\n---\n人工审核通过的本地制作稿；未自动发布。`
}
function articleHtml() {
  if (!article.value) return ''
  const escape = (value: string) =>
    value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  const markdown = new MarkdownIt({ html: false, linkify: false })
  markdown.renderer.rules.image = () => '<span>配图请另行下载已登记资产</span>'
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(article.value.title)}</title></head><body><h1>${escape(article.value.title)}</h1>${markdown.render(article.value.body)}</body></html>`
}
function downloadPackage() {
  const content = {
    format: 'ai-content-factory-deliverable',
    version: 1,
    taskId: props.task.id,
    kind: props.task.kind,
    approved: props.task.approved,
    notice: isMockMode
      ? 'Mock 交付包；媒体示例不代表当前任务真实生成结果。'
      : '真实交付包仅包含当前账号有权访问的任务元数据与资产清单。',
    task: props.task,
    article: article.value,
    assets: assets.value.map(asset => ({
      id: asset.id, name: asset.name, type: asset.type,
      createdAt: asset.createdAt, executionId: asset.executionId,
    })),
  }
  downloadText(JSON.stringify(content, null, 2), `${props.task.id}-deliverable.json`, 'application/json;charset=utf-8')
}
</script>

<template>
  <section class="panel task-assets" data-testid="task-assets-panel" aria-label="任务资产与交付">
    <div class="module-heading">
      <div>
        <span class="eyebrow">ASSETS & DELIVERY</span>
        <h2>{{ deliveryOnly ? task.title : '资产与交付' }}</h2>
        <p v-if="!deliveryOnly" class="saved-note">已登记资产、执行产物，以及审核通过后的下载与交付操作。</p>
      </div>
    </div>
    <section v-if="deliverableReady" class="delivery-panel" data-testid="task-delivery" aria-label="审核后下载与交付">
      <div class="delivery-heading">
        <div>
          <span class="eyebrow">DELIVERY</span>
          <h3>审核后下载与交付</h3>
          <p class="saved-note">任务已审核通过，可以下载或复制到其他平台；系统不会自动发布到外部平台。</p>
        </div>
        <span class="status-badge status-success">已审核，可交付</span>
      </div>
      <div v-if="isMockMode" class="notice">
        Mock 交付：项目内示例视频可以下载，但不代表当前任务真实生成结果。
      </div>
      <div class="delivery-actions">
        <template v-if="task.kind === 'video'">
          <a-button v-if="isMockMode" @click="downloadMockVideo">下载 Mock 示例视频</a-button>
          <a-button v-else-if="primaryVideoAsset" :disabled="downloading" @click="downloadAsset(primaryVideoAsset)">下载视频资产</a-button>
          <span v-else class="saved-note">暂无可下载的真实视频资产。</span>
          <a-button @click="copyText(task.title, '标题')">复制标题</a-button>
          <a-button @click="copyText(task.request.theme, '简介')">复制简介</a-button>
          <a-button v-if="subtitle" @click="downloadText(subtitle, `${task.id}.srt`, 'text/plain;charset=utf-8')">下载字幕</a-button>
        </template>
        <template v-else-if="article">
          <a-button @click="copyText(article.title, '标题')">复制标题</a-button>
          <a-button @click="copyText(article.body, '正文')">复制正文</a-button>
          <a-button @click="downloadText(articleMarkdown(), `${article.id}.md`, 'text/markdown;charset=utf-8')">下载 Markdown</a-button>
          <a-button @click="downloadText(articleHtml(), `${article.id}.html`, 'text/html;charset=utf-8')">下载 HTML</a-button>
        </template>
        <a-button type="primary" @click="downloadPackage">下载制作资料（JSON）</a-button>
      </div>
      <p class="saved-note">JSON 包含已保存创作资料和资产清单，不包含视频/图片二进制文件，请单独下载。暂无独立标签、摘要或封面字段，不自动编造。</p>
      <div v-if="!isMockMode" class="delivery-actions">
        <a-button v-for="asset in assets" :key="asset.id" :disabled="downloading"
          @click="downloadAsset(asset)">下载{{ asset.type }}：{{ asset.name }}</a-button>
      </div>
    </section>
    <p v-else-if="deliveryOnly" role="status">任务须审核通过且无未保存修改后才能下载交付。</p>
    <section v-if="!deliveryOnly" class="registered-media" aria-label="已登记资产">
      <h2>已登记资产 / 执行产物</h2>
      <p class="saved-note">资产是对应执行的产物，不保证反映后续人工修改；请核对执行编号、产出时间与已保存内容。</p>
      <p v-if="!assets.length" class="review-empty">暂无关联的已登记资产，或当前账号无权读取。</p>
      <article v-for="asset in assets" :key="asset.id" class="asset-card">
        <h4>{{ asset.name }} · {{ asset.type }}</h4>
        <p class="article-meta">
          {{ asset.id }} · 执行 {{ asset.executionId || '未记录' }} · 阶段 {{ asset.stageId || '未记录' }} · {{ asset.createdAt }}
        </p>
        <AuthorizedAsset v-if="!isMockMode" :id="asset.id" :name="asset.name" />
        <JsonCode v-else-if="asset.content && isJson(asset.content)" :value="asset.content" />
        <SafeMarkdown v-else-if="asset.content && /\.(md|markdown)$/i.test(asset.name)" :source="asset.content" />
        <div v-else-if="asset.content" class="saved-body">{{ asset.content }}</div>
        <p v-else>Mock 资产无可预览的实际内容，不加载占位图或示例媒体。</p>
      </article>
    </section>
  </section>
</template>

<style scoped>
.task-assets {
  min-width: 0;
  padding: 28px clamp(18px, 4vw, 52px);
  overflow-wrap: anywhere;
}
.module-heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 20px;
}
.module-heading h2 {
  margin: 4px 0 6px;
}
.module-heading p {
  margin: 0;
}
.registered-media,
.delivery-panel {
  max-width: 920px;
  margin: 0 auto;
  min-width: 0;
}
.asset-card {
  border-top: 1px solid var(--line);
  padding: 20px 0;
}
.saved-note,
.article-meta {
  color: #777889;
  font-size: 12px;
}
.saved-body {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.9;
}
.notice { color: #93621b; }
.delivery-panel {
  margin-bottom: 24px;
  padding: 24px;
  border: 2px solid #2d8a6d;
  border-radius: 16px;
  background: linear-gradient(135deg, #f1fbf6, #fff);
}
.delivery-heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}
.delivery-panel h3 { margin: 6px 0; }
.delivery-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 18px;
}
.task-assets :deep(video),
.task-assets :deep(img) {
  max-width: 100%;
  max-height: min(72vh, 720px);
  object-fit: contain;
}
.review-empty {
  padding: 24px;
  border: 1px dashed var(--line);
  border-radius: 10px;
  color: #777889;
}
@media (max-width: 600px) {
  .task-assets,
  .delivery-panel { padding: 16px; }
  .delivery-heading { flex-direction: column; }
}
</style>
