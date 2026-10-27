<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import PageHeader from '../../components/PageHeader.vue'
import { useFactoryStore } from '../../stores/factory'
import { useAuthStore } from '../../stores/auth'
import { imageUrlError } from '../../services/series'
import type { ContentSeries, ReviewFeedback } from '../../types'
import { aggregateFeedback } from '../../services/feedback'
import type { TableColumnsType } from 'ant-design-vue'

const store = useFactoryStore()
const auth = useAuthStore()
const open = ref(false)
const busy = ref(false)
const error = ref('')
const editingId = ref<string>()
const form = reactive({
  name: '',
  description: '',
  style: '',
  coverUrl: '',
  avatarUrl: '',
})
const series = computed(() => store.db.series ?? [])
const feedbackBusy = ref(false)
const feedbackError = ref('')
const summaries = reactive<Record<string, string>>({})
const feedbackGroups = computed(() => [
  ...series.value.map(row => ({ id: row.id, name: row.name })),
  ...[...new Set((store.db.feedback ?? []).map(row => row.seriesId).filter((id): id is string =>
    !!id && !series.value.some(row => row.id === id)))].sort().map(id => ({ id, name: `系列 ${id}` })),
  { id: '', name: '通用规则（适用于同类型的所有系列）' },
].map(scope => ({
  ...scope,
  kinds: (['video', 'article'] as const).map(kind => {
    const rows = (store.db.feedback ?? []).filter(row => (row.seriesId || '') === scope.id && row.kind === kind)
    return { kind, count: rows.length, open: rows.filter(row => row.status === 'open').length, groups: aggregateFeedback(rows) }
  }),
})))
const categoryLabels = { accuracy: '内容准确性', continuity: '连贯性', style: '风格', safety: '安全合规', other: '其他' }
const severityLabels = { minor: '轻微', major: '严重', critical: '关键' }
const statusLabels = { open: '待解决', resolved: '已解决', archived: '已归档' }
const tableRows = computed(() => feedbackGroups.value.flatMap(scope =>
  scope.kinds.flatMap(kind => kind.groups.map(group => ({
    ...group,
    seriesName: scope.id ? scope.name : '通用规则',
    scopeId: scope.id || '__general',
    kind: kind.kind,
    category: group.rows[0]!.category,
    severity: group.rows[0]!.severity,
    status: group.rows[0]!.status,
    count: group.rows.length,
  }))),
))
type SummaryRow = (typeof tableRows.value)[number]
const columns = computed<TableColumnsType<SummaryRow>>(() => [
  { title: '所属系列', dataIndex: 'seriesName', width: 160,
    filters: feedbackGroups.value.map(scope => ({ text: scope.id ? scope.name : '通用规则', value: scope.id || '__general' })),
    onFilter: (value, row) => row.scopeId === value },
  { title: '内容类型', dataIndex: 'kind', width: 100,
    filters: [{ text: '视频', value: 'video' }, { text: '图文', value: 'article' }],
    onFilter: (value, row) => row.kind === value },
  { title: '问题摘要', dataIndex: 'summary', width: 320 },
  { title: '分类', dataIndex: 'category', width: 120 },
  { title: '严重程度', dataIndex: 'severity', width: 110 },
  { title: '状态', dataIndex: 'status', width: 110,
    filters: Object.entries(statusLabels).map(([value, text]) => ({ text, value })),
    onFilter: (value, row) => row.status === value },
  { title: '问题数', dataIndex: 'count', width: 90, sorter: (a, b) => a.count - b.count },
  { title: '应用次数', dataIndex: 'appliedCount', width: 110, sorter: (a, b) => a.appliedCount - b.appliedCount },
])
async function saveFeedback(row: ReviewFeedback, status = row.status) {
  if (feedbackBusy.value || store.loading || !auth.can('tasks.update')) return
  feedbackBusy.value = true
  feedbackError.value = ''
  try {
    await store.updateFeedback(row.id, { summary: summaries[row.id] ?? row.summary, status })
    delete summaries[row.id]
  } catch (cause) {
    feedbackError.value = cause instanceof Error ? cause.message : '保存反馈失败'
  } finally { feedbackBusy.value = false }
}
function feedbackStatusPrompt(status: ReviewFeedback['status']) {
  if (status === 'resolved') return '确认将这条反馈标记为已解决？后续生成将不再按待解决问题优先使用。'
  if (status === 'archived') return '确认归档这条反馈？归档后不会参与后续生成规则，但记录仍会保留。'
  return '确认重新启用这条反馈？它将重新参与后续生成规则。'
}

function reset() {
  Object.assign(form, { name: '', description: '', style: '', coverUrl: '', avatarUrl: '' })
  editingId.value = undefined
  error.value = ''
}

function edit(row: ContentSeries) {
  Object.assign(form, {
    name: row.name,
    description: row.description,
    style: row.style,
    coverUrl: row.coverUrl ?? '',
    avatarUrl: row.avatarUrl ?? '',
  })
  editingId.value = row.id
  error.value = ''
  open.value = true
}

async function save() {
  if (busy.value || !editingId.value || !auth.can('tasks.update')) return
  if (!form.name.trim() || !form.description.trim() || !form.style.trim()) {
    error.value = '请填写系列名称、主题背景和统一风格'
    return
  }
  for (const [label, value] of [['封面', form.coverUrl], ['头像', form.avatarUrl]] as const) {
    const cause = imageUrlError(value)
    if (cause) {
      error.value = `${label}${cause}`
      return
    }
  }
  busy.value = true
  error.value = ''
  try {
    await store.saveSeries({
      name: form.name.trim(),
      description: form.description.trim(),
      style: form.style.trim(),
      coverUrl: form.coverUrl.trim() || null,
      avatarUrl: form.avatarUrl.trim() || null,
    }, editingId.value)
    open.value = false
    reset()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '保存系列失败'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <main class="page-stack">
    <PageHeader
      title="内容系列"
      eyebrow="CONTENT SERIES"
      description="统一管理内容主题、背景与创作风格，视频和文章工厂共用这些系列。"
    />
    <section class="panel series-page">
      <div class="section-head">
        <div>
          <h2>系列项目</h2>
          <p>在视频工厂或热点图文工厂创建系列，在此统一编辑系列信息、查看审核问题。</p>
        </div>
      </div>
      <a-empty v-if="!series.length" description="还没有内容系列" />
      <div v-else class="series-list">
        <article v-for="row in series" :key="row.id" class="series-row">
          <div>
            <h3>{{ row.name }}</h3>
            <p>{{ row.description }}</p>
            <small>统一风格：{{ row.style }}</small>
          </div>
          <a-button v-if="auth.can('tasks.update')" @click="edit(row)">编辑</a-button>
        </article>
      </div>
    </section>
    <section class="panel feedback-summary" aria-label="系列问题汇总">
      <div class="section-head">
        <div>
          <h2>系列问题汇总</h2>
          <p>按系列、类型或状态筛选，展开行查看来源问题和修改建议。</p>
        </div>
        <a-tag>{{ tableRows.length }} 项汇总</a-tag>
      </div>
      <a-alert type="info" show-icon message="仅待解决问题用于后续生成；已解决和归档记录保留。通用规则适用于同类型的所有系列，应用次数按来源记录累计。" />
      <a-alert v-if="feedbackError" type="error" show-icon :message="feedbackError" />
      <a-table
        class="feedback-table"
        :columns="columns"
        :data-source="tableRows"
        row-key="key"
        :loading="store.loading"
        :scroll="{ x: 1260 }"
        :pagination="{ defaultPageSize: 10, showSizeChanger: true, showTotal: (total: number) => `共 ${total} 项汇总` }"
        :locale="{ emptyText: '暂无匹配的审核问题' }"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.dataIndex === 'kind'">
            <a-tag :color="record.kind === 'video' ? 'blue' : 'purple'">{{ record.kind === 'video' ? '视频' : '图文' }}</a-tag>
          </template>
          <template v-else-if="column.dataIndex === 'category'">{{ categoryLabels[record.category as keyof typeof categoryLabels] }}</template>
          <template v-else-if="column.dataIndex === 'severity'">
            <a-tag :color="record.severity === 'critical' ? 'red' : record.severity === 'major' ? 'orange' : 'default'">{{ severityLabels[record.severity as keyof typeof severityLabels] }}</a-tag>
          </template>
          <template v-else-if="column.dataIndex === 'status'">
            <a-tag :color="record.status === 'open' ? 'orange' : record.status === 'resolved' ? 'green' : 'default'">{{ statusLabels[record.status as keyof typeof statusLabels] }}</a-tag>
          </template>
          <template v-else-if="column.dataIndex === 'summary'"><div class="summary-text">{{ record.summary }}</div></template>
        </template>
        <template #expandedRowRender="{ record }">
              <div v-for="row in record.rows" :key="row.id" class="feedback-source">
                <RouterLink :to="`/tasks/${encodeURIComponent(row.taskId)}`">来源任务 {{ row.taskId }}</RouterLink>
                <p>问题：{{ row.detail }}</p>
                <p>建议：{{ row.correction }} · 已应用 {{ row.appliedCount }} 次</p>
                <template v-if="auth.can('tasks.update')">
                  <a-textarea :value="summaries[row.id] ?? row.summary" :maxlength="4000" :rows="2" aria-label="防错摘要" :disabled="feedbackBusy || store.loading" @input="summaries[row.id] = ($event.target as HTMLTextAreaElement).value" />
                  <a-space wrap>
                    <a-button :disabled="feedbackBusy || store.loading" @click="saveFeedback(row)">保存摘要</a-button>
                    <a-popconfirm
                      v-if="row.status === 'open'"
                      :title="feedbackStatusPrompt('resolved')"
                      ok-text="确认解决"
                      cancel-text="取消"
                      :disabled="feedbackBusy || store.loading"
                      :ok-button-props="{ loading: feedbackBusy, disabled: feedbackBusy || store.loading }"
                      @confirm="saveFeedback(row, 'resolved')"
                    >
                      <a-button :disabled="feedbackBusy || store.loading">标记已解决</a-button>
                    </a-popconfirm>
                    <a-popconfirm
                      v-if="row.status !== 'archived'"
                      :title="feedbackStatusPrompt('archived')"
                      ok-text="确认归档"
                      cancel-text="取消"
                      :disabled="feedbackBusy || store.loading"
                      :ok-button-props="{ loading: feedbackBusy, disabled: feedbackBusy || store.loading }"
                      @confirm="saveFeedback(row, 'archived')"
                    >
                      <a-button :disabled="feedbackBusy || store.loading">归档</a-button>
                    </a-popconfirm>
                    <a-popconfirm
                      v-if="row.status !== 'open'"
                      :title="feedbackStatusPrompt('open')"
                      ok-text="确认重新启用"
                      cancel-text="取消"
                      :disabled="feedbackBusy || store.loading"
                      :ok-button-props="{ loading: feedbackBusy, disabled: feedbackBusy || store.loading }"
                      @confirm="saveFeedback(row, 'open')"
                    >
                      <a-button :disabled="feedbackBusy || store.loading">重新启用</a-button>
                    </a-popconfirm>
                  </a-space>
                </template>
              </div>
        </template>
      </a-table>
    </section>
    <a-modal
      v-model:open="open"
      title="编辑系列"
      :confirm-loading="busy"
      @ok="save"
      @cancel="reset"
    >
      <a-alert v-if="error" type="error" show-icon :message="error" />
      <div class="form-field"><label for="series-name">系列名称</label><a-input id="series-name" v-model:value="form.name" /></div>
      <div class="form-field"><label for="series-description">主题背景</label><a-textarea id="series-description" v-model:value="form.description" :rows="3" /></div>
      <div class="form-field"><label for="series-style">统一风格</label><a-input id="series-style" v-model:value="form.style" /></div>
      <div class="form-field"><label for="series-cover">封面图片 URL（可选）</label><a-input id="series-cover" v-model:value="form.coverUrl" /></div>
      <div class="form-field"><label for="series-avatar">头像图片 URL（可选）</label><a-input id="series-avatar" v-model:value="form.avatarUrl" /></div>
    </a-modal>
  </main>
</template>

<style scoped>
.series-page { display: grid; gap: 22px; }
.feedback-summary { display: grid; gap: 20px; min-width: 0; }
.feedback-table { min-width: 0; }
.summary-text { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.7; }
.feedback-source { display: grid; gap: 12px; padding: 20px; border-bottom: 1px solid #eeecf5; max-width: 960px; overflow-wrap: anywhere; }
.feedback-source:last-child { border-bottom: 0; }
.feedback-source p { margin: 0; white-space: pre-wrap; }
.section-head { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.section-head h2 { margin: 0 0 6px; }
.section-head p, .series-row p { margin: 0; color: #686579; }
.series-list { display: grid; gap: 12px; }
.series-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 18px; border: 1px solid #eeecf5; border-radius: 12px; }
.series-row h3 { margin: 0 0 6px; }
.series-row small { display: block; margin-top: 8px; color: #817b94; }
.form-field { display: grid; gap: 8px; margin-bottom: 16px; }
.form-field label { color: #3d3951; font-size: 13px; font-weight: 600; }
</style>
