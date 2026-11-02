<script setup lang="ts">
import { computed, reactive } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useFactoryStore } from '../stores/factory'
import { imageUrlError } from '../services/series'
import SeriesPicker from './SeriesPicker.vue'
import { useAuthStore } from '../stores/auth'
import { isMockMode } from '../api/mode'

const props = defineProps<{ items: { seriesId?: string | null }[]; unit: string; createKind?: 'video' | 'article'; extraSeries?: { id: string; name: string; description: string }[] }>()
const auth = useAuthStore()
const store = useFactoryStore()
const route = useRoute()
const router = useRouter()
const selected = computed(() => typeof route.query.series === 'string' ? route.query.series : '')
const failedImages = reactive(new Set<string>())
function visibleImage(url?: string | null) {
  return !!url && !imageUrlError(url) && !failedImages.has(url)
}
const groups = computed(() => {
  const names = new Map((store.db.series ?? []).map(row => [row.id, {
    id: row.id, name: row.name, description: row.description, coverUrl: row.coverUrl, avatarUrl: row.avatarUrl,
  }]))
  for (const row of props.extraSeries ?? []) if (!names.has(row.id))
    names.set(row.id, { ...row, coverUrl: null, avatarUrl: null })
  for (const item of props.items) {
    if (item.seriesId && !names.has(item.seriesId)) names.set(item.seriesId, {
      id: item.seriesId, name: '已关联系列（信息不可用）', description: '浏览此系列的已有项目', coverUrl: null, avatarUrl: null,
    })
  }
  return [...names.values()].map(row => ({ ...row, count: props.items.filter(item => item.seriesId === row.id).length }))
    .concat({ id: '__none', name: '未关联系列', description: '尚未加入系列的独立项目，都在这里。', coverUrl: null, avatarUrl: null, count: props.items.filter(item => !item.seriesId).length })
})
function select(series?: string) {
  void router.push({ query: { ...route.query, series: series || undefined } })
}
function listTarget(id: string) {
  return { query: { ...route.query, series: id } }
}
function creationTarget(id: string) {
  const seriesId = id === '__none' ? undefined : id
  return props.createKind === 'article' && isMockMode
    ? { path: '/hot-topics', query: { create: 'article', seriesId }, hash: '#custom-article' }
    : { path: '/video/new', query: { kind: props.createKind, seriesId } }
}
</script>

<template>
  <section class="page-stack" aria-label="按系列浏览">
    <a-alert v-if="store.error" type="error" show-icon :message="String(store.error)" />
    <span v-if="store.loading" role="status">正在加载系列与项目…</span>
    <template v-if="!selected">
      <div class="section-head"><h2>内容系列</h2><span>{{ items.length }} {{ unit }}</span><SeriesPicker v-if="createKind && auth.can('tasks.create')" create-only /></div>
      <div class="series-grid">
        <article v-for="group in groups" :key="group.id" class="panel series-card">
        <div class="series-card-content">
          <span class="series-cover" aria-hidden="true">
            <img v-if="visibleImage(group.coverUrl)" :src="group.coverUrl!" alt="" loading="lazy" referrerpolicy="no-referrer" @error="failedImages.add(group.coverUrl!)" />
            <span v-else class="cover-fallback">{{ group.id === '__none' ? '独立创作' : '内容系列' }}</span>
          </span>
          <span class="series-body">
            <span class="series-avatar" aria-hidden="true">
              <img v-if="visibleImage(group.avatarUrl)" :src="group.avatarUrl!" alt="" loading="lazy" referrerpolicy="no-referrer" @error="failedImages.add(group.avatarUrl!)" />
              <span v-else>{{ group.id === '__none' ? '集' : Array.from(group.name)[0] }}</span>
            </span>
            <strong :title="group.name">{{ group.name }}</strong>
            <span class="series-description" :title="group.description">{{ group.description || '暂无系列介绍' }}</span>
          </span>
        </div>
        <div class="series-action-bar" aria-label="系列操作">
          <RouterLink :to="listTarget(group.id)" class="series-action series-list-link">
            查看{{ createKind === 'video' ? '视频' : '文章' }}列表
            <span class="series-action-count" :aria-label="`${group.count} ${unit}`">{{ group.count }}</span>
          </RouterLink>
          <RouterLink v-if="createKind && auth.can('tasks.create')" :to="creationTarget(group.id)" class="series-action series-create-link">
            {{ createKind === 'video' ? '创建视频' : '创建文章' }}
          </RouterLink>
        </div>
        </article>
      </div>
    </template>
    <template v-else>
      <div class="section-head">
        <a-button @click="select()">返回系列</a-button>
        <h2>{{ groups.find(group => group.id === selected)?.name || '系列不存在或不可访问' }}</h2>
        <span>{{ groups.find(group => group.id === selected)?.count ?? 0 }} {{ unit }}</span>
      </div>
      <slot :series="selected" />
    </template>
  </section>
</template>

<style scoped>
.series-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(260px, 100%), 1fr)); gap: 20px; }
.series-card { display: flex; flex-direction: column; min-width: 0; padding: 0; text-align: left; color: inherit; font: inherit; border: 1px solid #e4e1ef; border-radius: 18px; overflow: hidden; overflow-wrap: anywhere; background: #fff; transition: box-shadow .2s, border-color .2s, transform .2s; }
.series-card:hover { border-color: #635bdb; box-shadow: 0 8px 24px #42387818; transform: translateY(-2px); }
.series-card-content { display: flex; flex: 1; flex-direction: column; min-width: 0; }
.series-action-bar { display: flex; align-items: center; justify-content: space-between; gap: 16px; min-height: 42px; margin: 0 20px 18px; padding-top: 14px; border-top: 1px solid #eeecf5; }
.series-action { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-width: 0; padding: 5px 0; border: 0; background: transparent; color: #635bdb; font-size: 13px; font-weight: 600; line-height: 1.5; text-align: left; text-decoration: none; white-space: nowrap; transition: color .2s, opacity .2s; }
.series-action:hover { color: #40379d; text-decoration: none; opacity: .86; }
.series-action:focus-visible { outline: 3px solid #b4aefa; outline-offset: 3px; border-radius: 4px; }
.series-action-count { display: inline-grid; place-items: center; min-width: 20px; height: 20px; padding: 0 5px; border-radius: 10px; background: #eeebff; color: #5148bb; font-size: 12px; font-weight: 700; line-height: 1; }
.series-create-link { color: #817b94; }
.series-create-link:hover { color: #5148bb; }
.series-cover { display: grid; place-items: center; width: 100%; aspect-ratio: 16 / 7; background: radial-gradient(ellipse at top right, #c4b5fd, transparent 65%), linear-gradient(125deg, #eeebff, #dceaf9); }
.cover-fallback { color: #635b92; font-size: 14px; letter-spacing: .25em; }
.series-cover img, .series-avatar img { width: 100%; height: 100%; object-fit: cover; }
.series-cover img { aspect-ratio: 16 / 7; }
.series-body { display: flex; flex: 1; flex-direction: column; gap: 10px; padding: 0 20px 20px; width: 100%; box-sizing: border-box; }
.series-avatar { display: grid; place-items: center; width: 56px; height: 56px; margin-top: -28px; position: relative; overflow: hidden; border: 3px solid white; border-radius: 16px; background: #635b9e; color: white; font-size: 24px; box-shadow: 0 3px 10px #42387820; }
.series-card strong { font-size: 18px; line-height: 1.5; }
.series-description { color: #686579; font-size: 14px; line-height: 1.6; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; min-height: 4.8em; }
.section-head { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; }
@media (max-width: 520px) {
  .series-action-bar { gap: 10px; }
  .series-action { font-size: 12px; }
}
</style>
