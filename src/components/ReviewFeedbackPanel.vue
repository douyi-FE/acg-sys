<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { message, Card as ACard, Descriptions as ADescriptions, DescriptionsItem as ADescriptionsItem } from 'ant-design-vue'
import type { ReviewIssue, ReviewFeedback, VideoTask } from '../types'
import { useFactoryStore } from '../stores/factory'
import { useAuthStore } from '../stores/auth'
import { isMockMode } from '../api/mode'
import { reviewActionReason } from '../services/pipeline'

const props = defineProps<{
  task: VideoTask
  dirty?: boolean
  externalBusy?: boolean
  variant?: 'default' | 'final'
}>()
const store = useFactoryStore()
const auth = useAuthStore()
const busy = ref(false)
const drawer = ref(false)
const submitted = ref(false)
const reviewStatus = computed(() => {
  const { status, approved } = props.task
  if (status === 'SUCCESS' && approved) return '最终人工审核已通过，任务已进入可交付状态。'
  if (status === 'CANCELLED') return '任务已取消，无法进行最终人工审核。'
  if (status === 'FAILED') return '生产失败或已驳回，请在生产控制中处理后重新完成生产。'
  if (status === 'WAITING') return '等待生产继续；生产完成后才能进行最终人工审核。'
  if (status === 'QUEUED' || status === 'RUNNING') return '等待生产完成，暂不可进行最终人工审核。'
  return '生产已完成，可审核；请核对产物后决定通过或驳回。'
})
function reason(action: 'approve' | 'reject') {
  const context = { permitted: auth.can('tasks.update'), available: true, busy: busy.value || props.externalBusy || store.loading, dirty: props.dirty }
  if (isMockMode) return reviewActionReason(store.db, props.task, action, context)
  if (!context.permitted) return '缺少 tasks.update 权限'
  if (context.busy || context.dirty) return '请等待操作完成并保存或放弃修改'
  if (props.task.approved || !['SUCCESS', 'REVIEWING'].includes(props.task.status)) return '任务尚未就绪或已审核'
  if (action === 'approve' && !store.db.assets.some(asset => (asset.taskId === props.task.id ||
    (!asset.taskId && !!asset.executionId && store.db.executions?.some(run => run.id === asset.executionId && run.taskId === props.task.id))) &&
    asset.type === (props.task.kind === 'video' ? '视频' : '文章'))) return '缺少可访问的实际视频/文本资产'
  return undefined
}
const issue = reactive<ReviewIssue>({ category: 'accuracy', severity: 'major', detail: '', correction: '', scope: props.task.seriesId ? 'series' : 'kind' })
const summaries = reactive<Record<string, string>>({})
const history = computed(() => (store.db.feedback ?? []).filter(row => row.kind === props.task.kind &&
  (!row.seriesId || row.seriesId === props.task.seriesId)))
const groups = computed(() => [...new Set(history.value.map(row => row.seriesId || ''))].map(id => ({
  id, name: id ? store.db.series?.find(row => row.id === id)?.name || id : '全部系列（通用）',
  rows: history.value.filter(row => (row.seriesId || '') === id),
})))
const disabled = computed(() => busy.value || props.externalBusy || store.loading || props.dirty || !auth.can('tasks.update'))
async function review(action: 'approve' | 'reject') {
  if (reason(action)) return
  submitted.value = action === 'reject'
  if (action === 'reject' && (!issue.detail.trim() || !issue.correction.trim())) return
  busy.value = true
  try {
    await store.review(props.task, action, action === 'reject' ? { ...issue } : undefined)
    issue.detail = issue.correction = ''
    drawer.value = false
    submitted.value = false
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
function feedbackStatusPrompt(status: ReviewFeedback['status']) {
  if (status === 'resolved') return '确认将这条反馈标记为已解决？后续生成将不再按待解决问题优先使用。'
  if (status === 'archived') return '确认归档这条反馈？归档后不会参与后续生成规则，但记录仍会保留。'
  return '确认重新启用这条反馈？它将重新参与后续生成规则。'
}
</script>

<template>
  <section
    class="feedback-panel"
    :class="{
      'final-review-panel': props.variant === 'final',
      'review-approved': task.status === 'SUCCESS' && task.approved,
    }"
    aria-label="最终人工审核"
  >
    <h3>最终人工审核</h3>
    <p class="review-note">决定本任务是否进入可交付状态。请在核对已保存产物后选择通过或驳回；质量评分和历史防错记录仅作为辅助信息。</p>
    <p class="review-status" role="status" data-testid="final-review-status">{{ reviewStatus }}</p>
    <p v-if="!isMockMode">真实审核针对本任务已保存的执行产物。文章编辑与独立文章存储尚未接入；请先核对已登记文本资产全文。</p>
    <a-space wrap>
      <a-popconfirm
        title="确认人工通过？"
        description="确认后会写入审核结果并保留审计记录；不会向外部平台发布内容。"
        ok-text="确认通过"
        cancel-text="再检查一下"
        :disabled="!!reason('approve') || busy"
        :ok-button-props="{ loading: busy, disabled: !!reason('approve') || busy }"
        @confirm="review('approve')"
      >
        <a-button type="primary" :loading="busy" :disabled="!!reason('approve') || busy">人工通过</a-button>
      </a-popconfirm>
      <a-button :disabled="!!reason('reject')" @click="drawer = true; submitted = false">驳回 / 要求修改</a-button>
    </a-space>
    <p id="approve-reason" role="status">{{ reason('approve') || '当前可以人工审核：通过无需填写问题，驳回时再填写原因和修改建议。' }}</p>
    <p v-if="task.approved">人工审核已通过；审核记录保留在任务日志 / 服务端审计中。</p>
    <a-drawer v-model:open="drawer" title="驳回 / 要求修改" width="min(560px, 100vw)">
    <a-form layout="vertical" class="feedback-form" @submit.prevent="review('reject')">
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
      <a-form-item label="问题详情" required :validate-status="submitted && !issue.detail.trim() ? 'error' : ''" :help="submitted && !issue.detail.trim() ? '请填写问题详情' : undefined" extra="请描述具体位置、错误表现和原因">
        <a-textarea v-model:value="issue.detail" aria-label="问题详情" :maxlength="4000" :rows="4" show-count placeholder="例如：第 3 个镜头人物服装与前一镜头不一致，导致角色连续性被破坏。" />
      </a-form-item>
      <a-form-item label="修改建议" required :validate-status="submitted && !issue.correction.trim() ? 'error' : ''" :help="submitted && !issue.correction.trim() ? '请填写修改建议' : undefined" extra="该建议会自动形成后续生成的防错规则">
        <a-textarea v-model:value="issue.correction" aria-label="修改建议" :maxlength="4000" :rows="4" show-count placeholder="例如：固定角色服装、发型和主要配色，并在生成分镜时优先检查相邻镜头一致性。" />
      </a-form-item>
      <a-space wrap>
        <a-button type="primary" html-type="submit" :disabled="disabled">驳回并保存反馈</a-button>
        <a-button @click="drawer = false">取消</a-button>
      </a-space>
    </a-form>
    </a-drawer>
    <a-collapse :bordered="false">
    <a-collapse-panel key="history" header="历史反馈与防错记录">
    <details v-if="task.request.feedback?.items.length">
      <summary>本次生成采用的防错快照（{{ task.request.feedback.items.length }} 条）</summary>
      <pre>{{ task.request.feedback.context }}</pre>
    </details>
    <div class="history-heading">
      <div>
        <h4>历史防错记录</h4>
        <p>按{{ task.kind === 'video' ? '视频' : '图文' }}类型和系列复用，仅用于后续生成参考，不影响本次人工通过。</p>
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
              <a-popconfirm
                v-if="row.status === 'open'"
                :title="feedbackStatusPrompt('resolved')"
                ok-text="确认解决"
                cancel-text="取消"
                :disabled="disabled"
                :ok-button-props="{ loading: busy, disabled }"
                @confirm="save(row, 'resolved')"
              >
                <a-button size="small" :disabled="disabled">标记已解决</a-button>
              </a-popconfirm>
              <a-popconfirm
                v-if="row.status !== 'archived'"
                :title="feedbackStatusPrompt('archived')"
                ok-text="确认归档"
                cancel-text="取消"
                :disabled="disabled"
                :ok-button-props="{ loading: busy, disabled }"
                @confirm="save(row, 'archived')"
              >
                <a-button size="small" danger :disabled="disabled">归档</a-button>
              </a-popconfirm>
              <a-popconfirm
                v-else
                :title="feedbackStatusPrompt('open')"
                ok-text="确认重新启用"
                cancel-text="取消"
                :disabled="disabled"
                :ok-button-props="{ loading: busy, disabled }"
                @confirm="save(row, 'open')"
              >
                <a-button size="small" danger :disabled="disabled">重新启用</a-button>
              </a-popconfirm>
            </a-space>
          </a-card>
        </div>
      </a-collapse-panel>
    </a-collapse>
    </a-collapse-panel>
    </a-collapse>
  </section>
</template>

<style scoped>
.feedback-panel { display: grid; gap: 22px; margin: 24px auto; max-width: 1040px; padding: 24px; border: 1px solid #e5e1f2; border-radius: 16px; background: linear-gradient(180deg, #fcfbff, #fff); box-shadow: 0 10px 28px #4038780d; }
.feedback-panel.final-review-panel { border: 2px solid #ba842a; background: linear-gradient(180deg, #fff9ed, #fff); box-shadow: 0 12px 32px #ba842a1c; }
.feedback-panel.final-review-panel h3 { color: #805613; }
.feedback-panel.final-review-panel.review-approved { border-color: #2d8a6d; background: linear-gradient(180deg, #f1fbf6, #fff); }
.feedback-panel.final-review-panel.review-approved h3 { color: #17634e; }
.feedback-panel > .review-status { font-weight: 600; color: #514b3b; }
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
