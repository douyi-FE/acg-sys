<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import PageHeader from '../../components/PageHeader.vue'
import { useFactoryStore } from '../../stores/factory'
import { useAuthStore } from '../../stores/auth'
import { imageUrlError } from '../../services/series'
import type { ContentSeries, ReviewFeedback } from '../../types'
import { aggregateFeedback } from '../../services/feedback'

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
  if (busy.value || !auth.can(editingId.value ? 'tasks.update' : 'tasks.create')) return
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
          <p>创建或编辑系列后，可从视频工厂和热点工厂的系列卡片继续创作。</p>
        </div>
        <a-button v-if="auth.can('tasks.create')" type="primary" @click="reset(); open = true">新建系列</a-button>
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
      <h2>系列问题汇总</h2>
      <p>按系列和内容类型汇总相同分类、严重程度、状态及摘要的问题。仅待解决问题用于后续生成；已解决和归档记录及既有生成快照保留。应用次数为来源记录的累计应用次数。</p>
      <a-alert v-if="feedbackError" type="error" show-icon :message="feedbackError" />
      <article v-for="scope in feedbackGroups" :key="scope.id" class="feedback-scope">
        <h3>{{ scope.name }}</h3>
        <div v-for="kind in scope.kinds" :key="kind.kind">
          <h4>{{ kind.kind === 'video' ? '视频' : '图文' }} · {{ kind.groups.length }} 项汇总 / {{ kind.count }} 条问题 / {{ kind.open }} 条待解决</h4>
          <a-empty v-if="!kind.count" description="暂无审核问题" :image-style="{ height: '32px' }" />
          <a-card v-for="group in kind.groups" :key="group.key" size="small" class="feedback-group">
            <a-space wrap>
              <a-tag>{{ group.rows[0]!.category }}</a-tag>
              <a-tag>{{ group.rows[0]!.severity }}</a-tag>
              <a-tag>{{ { open: '待解决', resolved: '已解决', archived: '已归档' }[group.rows[0]!.status] }}</a-tag>
              <span>{{ group.rows.length }} 条问题 · 累计应用 {{ group.appliedCount }} 次</span>
            </a-space>
            <p>{{ group.summary }}</p>
            <details>
              <summary>来源任务与原始问题 · 编辑 / 解决 / 归档</summary>
              <div v-for="row in group.rows" :key="row.id" class="feedback-source">
                <RouterLink :to="`/tasks/${encodeURIComponent(row.taskId)}`">来源任务 {{ row.taskId }}</RouterLink>
                <p>问题：{{ row.detail }}</p>
                <p>建议：{{ row.correction }} · 已应用 {{ row.appliedCount }} 次</p>
                <template v-if="auth.can('tasks.update')">
                  <a-textarea :value="summaries[row.id] ?? row.summary" :maxlength="4000" :rows="2" aria-label="防错摘要" :disabled="feedbackBusy || store.loading" @input="summaries[row.id] = ($event.target as HTMLTextAreaElement).value" />
                  <a-space wrap>
                    <a-button :disabled="feedbackBusy || store.loading" @click="saveFeedback(row)">保存摘要</a-button>
                    <a-button v-if="row.status === 'open'" :disabled="feedbackBusy || store.loading" @click="saveFeedback(row, 'resolved')">标记已解决</a-button>
                    <a-button v-if="row.status !== 'archived'" :disabled="feedbackBusy || store.loading" @click="saveFeedback(row, 'archived')">归档</a-button>
                    <a-button v-if="row.status !== 'open'" :disabled="feedbackBusy || store.loading" @click="saveFeedback(row, 'open')">重新启用</a-button>
                  </a-space>
                </template>
              </div>
            </details>
          </a-card>
        </div>
      </article>
    </section>
    <a-modal
      v-model:open="open"
      :title="editingId ? '编辑系列' : '新建系列'"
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
.feedback-summary, .feedback-scope { display: grid; gap: 16px; }
.feedback-scope { border-top: 1px solid #eeecf5; padding-top: 16px; }
.feedback-group { margin-bottom: 12px; overflow-wrap: anywhere; }
.feedback-source { display: grid; gap: 10px; padding: 16px 0; border-bottom: 1px solid #eeecf5; }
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
