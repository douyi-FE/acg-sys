<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useAutomationIndex } from '../../stores/automation'
import { useFactoryStore } from '../../stores/factory'
import PageHeader from '../../components/PageHeader.vue'
import SeriesBrowser from '../../components/SeriesBrowser.vue'
import StatusBadge from '../../components/StatusBadge.vue'
import { useRoute } from 'vue-router'
import { TASK_STATUS_LABELS } from '../../types'
defineProps<{ embedded?: boolean }>()
const store = useFactoryStore()
const automation = useAutomationIndex()
onMounted(() => automation.refresh())
const route = useRoute()
const query = ref('')
const status = ref('')
watch(() => route.query.series, () => { query.value = ''; status.value = '' })
const taskById = computed(() => new Map(store.db.tasks.map(task => [task.id, task])))
const standaloneTasks = computed(() => store.db.tasks.filter(task =>
  task.kind === 'article' && !store.db.articles.some(article => article.taskId === task.id)))
const projects = computed(() => [
  ...store.db.articles.map(article => ({ seriesId: taskById.value.get(article.taskId)?.seriesId })),
  ...standaloneTasks.value,
  ...automation.articles.map(article => ({ seriesId: article.series.id })),
])
function inSeries(seriesId?: string | null) {
  return route.query.series === '__none' ? !seriesId : seriesId === route.query.series
}
const articles = computed(() =>
  store.db.articles.filter(
    (a) => inSeries(taskById.value.get(a.taskId)?.seriesId) &&
      a.title.toLowerCase().includes(query.value.trim().toLowerCase()) && (!status.value || a.status === status.value),
  ),
)
const tasks = computed(() => standaloneTasks.value.filter(task => inSeries(task.seriesId) &&
  task.title.toLowerCase().includes(query.value.trim().toLowerCase()) && (!status.value || task.status === status.value)))
const automaticArticles = computed(() => automation.articles.filter(article => inSeries(article.series.id) &&
  article.title.toLowerCase().includes(query.value.trim().toLowerCase()) && (!status.value || status.value === article.status)))
</script>
<template>
  <div class="page-stack">
    <PageHeader
      v-if="!embedded"
      title="文章库"
      eyebrow="EDITORIAL WORKSPACE"
      description="所有选题、提纲、正文和核验记录集中保存。"
      ><router-link to="/hot-topics"
        ><a-button type="primary">从热点创建文章</a-button></router-link
      ></PageHeader
    >
    <a-alert v-if="automation.error" type="warning" :message="automation.error" />
    <SeriesBrowser :items="projects" :extra-series="automation.series" unit="个文章项目" :create-kind="embedded ? 'article' : undefined">
    <div class="filters">
      <a-input
        v-model:value="query"
        allow-clear
        placeholder="搜索文章标题"
        aria-label="搜索文章项目"
      /><a-select
        v-model:value="status"
        :options="[
          { value: '', label: '全部状态' },
          { value: 'draft', label: '草稿' },
          { value: 'review', label: '核验中' },
          { value: 'approved', label: '已人工审核' },
          { value: 'AWAITING_REVIEW', label: '自动化文章 · 待人工审核' },
          { value: 'APPROVED', label: '自动化文章 · 已放行（发布状态见详情）' },
          { value: 'REJECTED', label: '自动化文章 · 已拒绝' },
          ...Object.entries(TASK_STATUS_LABELS).map(([value, label]) => ({ value, label: `生产任务 · ${label}` })),
        ]"
      />
    </div>
    <p class="muted">{{ articles.length + tasks.length + automaticArticles.length }} 个结果 · 草稿与其生产任务计为同一个项目；自动化文章独立存储</p>
    <section
      v-if="articles.length || tasks.length || automaticArticles.length"
      class="article-grid"
    >
      <article v-for="article in automaticArticles" :key="`automation:${article.id}`" class="panel">
        <span class="eyebrow">自动化文章 · {{ article.status }}</span>
        <h2>{{ article.title }}</h2>
        <p>{{ article.body.slice(0, 160) }}</p>
        <router-link :to="{ path: '/hot-topics', query: { automationArticle: article.id }, hash: `#automation-${article.id}` }">查看自动化文章与审核详情 →</router-link>
      </article>
      <article
        v-for="article in articles"
        :key="article.id"
        class="panel"
      >
        <span class="eyebrow">{{ article.platform }}</span>
        <h2>{{ article.title }}</h2>
        <p>{{ article.body.slice(0, 160) }}…</p>
        <div class="meta">
          <a-tag :color="article.status === 'approved' ? 'green' : 'purple'">{{
            { draft: '草稿', review: '核验中', approved: '已人工审核' }[article.status]
          }}</a-tag
          ><span>{{ article.body.length }} 字符</span>
        </div>
        <div class="actions">
          <router-link :to="`/articles/${article.id}`"><a-button>打开编辑器</a-button></router-link
          ><router-link :to="`/tasks/${article.taskId}`">生产进度 →</router-link>
        </div>
      </article>
      <article v-for="task in tasks" :key="task.id" class="panel">
        <span class="eyebrow">文章生产任务 · 暂无编辑器草稿</span>
        <h2>{{ task.title }}</h2>
        <StatusBadge :status="task.status" />
        <div class="actions"><router-link :to="`/tasks/${task.id}`">查看生产进度与内容 →</router-link></div>
      </article>
    </section>
    <div
      v-else
      class="panel empty-state"
    >
      <h3>还没有匹配的文章</h3>
      <p>从热点分析创建一份草稿，开始内容生产。</p>
      <router-link to="/hot-topics">前往热点工厂 →</router-link>
    </div>
    </SeriesBrowser>
  </div>
</template>
<style scoped>
.filters {
  display: grid;
  grid-template-columns: 1fr 180px;
  gap: 12px;
}
.article-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 18px;
}
.article-grid h2 {
  font-size: 18px;
  line-height: 1.6;
}
.article-grid p {
  font-size: 12px;
  line-height: 1.9;
  color: #9694a3;
  min-height: 60px;
  white-space: pre-line;
}
.meta,
.actions {
  display: flex;
  gap: 12px;
  align-items: center;
  font-size: 12px;
  color: #999;
  margin-top: 18px;
}
.actions {
  justify-content: space-between;
}
@media (max-width: 650px) {
  .article-grid {
    grid-template-columns: 1fr;
  }
  .filters {
    grid-template-columns: 1fr;
  }
}
</style>
