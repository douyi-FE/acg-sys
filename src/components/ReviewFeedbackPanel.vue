<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { message } from 'ant-design-vue'
import type { ReviewIssue, ReviewFeedback, VideoTask } from '../types'
import { useFactoryStore } from '../stores/factory'
import { useAuthStore } from '../stores/auth'
import { isMockMode } from '../api/mode'
import { reviewActionReason } from '../services/pipeline'

const props = defineProps<{ task: VideoTask; dirty?: boolean }>()
const store = useFactoryStore()
const auth = useAuthStore()
const busy = ref(false)
const issue = reactive<ReviewIssue>({ category: 'accuracy', severity: 'major', detail: '', correction: '', scope: props.task.seriesId ? 'series' : 'kind' })
const summaries = reactive<Record<string, string>>({})
const history = computed(() => (store.db.feedback ?? []).filter(row => row.kind === props.task.kind &&
  (!row.seriesId || row.seriesId === props.task.seriesId)))
const groups = computed(() => [...new Set(history.value.map(row => row.seriesId || ''))].map(id => ({
  id, name: id ? store.db.series?.find(row => row.id === id)?.name || id : '全部系列（通用）',
  rows: history.value.filter(row => (row.seriesId || '') === id),
})))
const disabled = computed(() => busy.value || store.loading || props.dirty || !auth.can('tasks.update'))
const reviewable = computed(() => isMockMode ? !reviewActionReason(store.db, props.task, 'reject') :
  ['SUCCESS', 'REVIEWING'].includes(props.task.status) && !props.task.approved)
async function review(action: 'approve' | 'reject') {
  if (disabled.value) return
  busy.value = true
  try {
    await store.review(props.task, action, action === 'reject' ? { ...issue } : undefined)
    issue.detail = issue.correction = ''
    message.success(action === 'approve' ? '人工审核已通过' : '已保存问题与防错摘要；任务等待修改')
  } catch (error) { message.error(error instanceof Error ? error.message : '保存失败') }
  finally { busy.value = false }
}
async function save(row: ReviewFeedback, status = row.status) {
  if (disabled.value) return
  busy.value = true
  try {
    await store.updateFeedback(row.id, { summary: summaries[row.id] ?? row.summary, status })
    message.success('反馈摘要已保存')
  } catch (error) { message.error(error instanceof Error ? error.message : '保存失败') }
  finally { busy.value = false }
}
</script>

<template>
  <section class="feedback-panel" aria-label="人工审核反馈">
    <h3>人工审核与历史防错</h3>
    <p v-if="!isMockMode">真实审核针对本任务已保存的执行产物。文章编辑与独立文章存储尚未接入；请先核对已登记文本资产全文。</p>
    <a-form v-if="reviewable" layout="vertical" class="feedback-form" @submit.prevent="review('reject')">
      <div class="feedback-form-grid">
        <a-form-item label="问题分类" required>
          <a-select v-model:value="issue.category" :options="[
            { value: 'accuracy', label: '事实准确性' },
            { value: 'continuity', label: '连续性' },
            { value: 'style', label: '风格' },
            { value: 'safety', label: '安全合规' },
            { value: 'other', label: '其他' },
          ]" />
        </a-form-item>
        <a-form-item label="严重程度" required>
          <a-select v-model:value="issue.severity" :options="[
            { value: 'minor', label: '一般' },
            { value: 'major', label: '严重' },
            { value: 'critical', label: '关键' },
          ]" />
        </a-form-item>
        <a-form-item label="防错范围" required>
          <a-select v-model:value="issue.scope" :options="[
            { value: 'kind', label: `所有${task.kind === 'video' ? '视频' : '图文'}系列` },
            ...(task.seriesId ? [{ value: 'series', label: '仅当前系列' }] : []),
          ]" />
        </a-form-item>
      </div>
      <a-form-item label="问题详情" required extra="请描述具体位置、错误表现和原因">
        <a-textarea v-model:value="issue.detail" :maxlength="4000" :rows="4" show-count placeholder="例如：第 3 个镜头人物服装与前一镜头不一致，导致角色连续性被破坏。" />
      </a-form-item>
      <a-form-item label="修改建议" required extra="该建议会自动形成后续生成的防错规则">
        <a-textarea v-model:value="issue.correction" :maxlength="4000" :rows="4" show-count placeholder="例如：固定角色服装、发型和主要配色，并在生成分镜时优先检查相邻镜头一致性。" />
      </a-form-item>
      <a-space wrap>
        <a-button type="primary" html-type="submit" :disabled="disabled">驳回并保存反馈</a-button>
        <a-button v-if="!isMockMode" :disabled="disabled" @click="review('approve')">核对产物后通过</a-button>
      </a-space>
    </a-form>
    <details v-if="task.request.feedback?.items.length">
      <summary>本次生成采用的防错快照（{{ task.request.feedback.items.length }} 条）</summary>
      <pre>{{ task.request.feedback.context }}</pre>
    </details>
    <div class="history-heading">
      <div>
        <h4>历史问题总结</h4>
        <p>按{{ task.kind === 'video' ? '视频' : '图文' }}类型和系列复用。已解决问题保留记录但不再注入，归档后停止应用。</p>
      </div>
      <a-tag color="purple">{{ history.length }} 条反馈</a-tag>
    </div>
    <a-empty v-if="!groups.length" description="暂无历史反馈" />
    <a-collapse v-else class="history-collapse" :bordered="false">
      <a-collapse-panel v-for="group in groups" :key="group.id" :header="`${group.name} · ${group.rows.length} 条`">
        <div class="history-list">
          <a-card v-for="row in group.rows" :key="row.id" size="small" class="history-card">
            <template #title>
              <div class="history-card-title">
                <span>{{ row.category }}</span>
                <a-tag :color="row.severity === 'critical' ? 'red' : row.severity === 'major' ? 'orange' : 'blue'">{{ row.severity }}</a-tag>
                <a-tag :color="row.status === 'open' ? 'purple' : row.status === 'resolved' ? 'green' : 'default'">{{ row.status }}</a-tag>
              </div>
            </template>
            <template #extra>已应用 {{ row.appliedCount }} 次</template>
            <RouterLink :to="`/tasks/${encodeURIComponent(row.taskId)}`">来源任务 {{ row.taskId }}</RouterLink>
            <p class="history-meta">{{ row.createdAt }}</p>
            <a-descriptions :column="1" size="small" bordered>
              <a-descriptions-item label="问题详情">{{ row.detail }}</a-descriptions-item>
              <a-descriptions-item label="修改建议">{{ row.correction }}</a-descriptions-item>
            </a-descriptions>
            <a-form-item label="防错摘要" class="summary-field">
              <a-textarea :value="summaries[row.id] ?? row.summary" :maxlength="4000" :rows="3" show-count :disabled="disabled" @input="summaries[row.id] = ($event.target as HTMLTextAreaElement).value" />
            </a-form-item>
            <a-space wrap>
              <a-button size="small" type="primary" ghost :disabled="disabled" @click="save(row)">保存摘要</a-button>
              <a-button size="small" :disabled="disabled" @click="save(row, 'resolved')">标记已解决</a-button>
              <a-button size="small" danger :disabled="disabled" @click="save(row, row.status === 'archived' ? 'open' : 'archived')">{{ row.status === 'archived' ? '重新启用' : '归档' }}</a-button>
            </a-space>
          </a-card>
        </div>
      </a-collapse-panel>
    </a-collapse>
  </section>
</template>

<style scoped>
.feedback-panel { display: grid; gap: 22px; margin: 24px auto; max-width: 1040px; padding: 24px; border: 1px solid #e5e1f2; border-radius: 16px; background: linear-gradient(180deg, #fcfbff, #fff); box-shadow: 0 10px 28px #4038780d; }
.feedback-panel h3, .feedback-panel h4 { margin: 0; color: #29263d; }
.feedback-panel > p { margin: 0; color: #706c82; font-size: 13px; line-height: 1.7; }
.feedback-form { padding: 20px; border: 1px solid #ebe8f5; border-radius: 12px; background: #fff; }
.feedback-form-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
.history-heading { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding-top: 4px; }
.history-heading p { margin: 6px 0 0; color: #706c82; font-size: 13px; line-height: 1.6; }
.history-collapse { background: transparent; }
.history-collapse :deep(.ant-collapse-header) { padding: 14px 0 !important; color: #413d59; font-weight: 650; }
.history-collapse :deep(.ant-collapse-content-box) { padding: 0 0 8px !important; }
.history-list { display: grid; gap: 14px; }
.history-card { border-color: #ebe8f5; }
.history-card-title { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.history-card-title > span { color: #3d3857; }
.history-meta { margin: 8px 0 14px; color: #9691a7; font-size: 12px; }
.summary-field { margin-top: 16px; margin-bottom: 12px; }
pre { margin: 0; padding: 12px; border-radius: 8px; background: #f7f5ff; white-space: pre-wrap; overflow-wrap: anywhere; }
@media (max-width: 700px) {
  .feedback-panel { padding: 16px; }
  .feedback-form { padding: 14px; }
  .feedback-form-grid { grid-template-columns: 1fr; gap: 0; }
  .history-heading { align-items: flex-start; flex-direction: column; }
}
</style>
