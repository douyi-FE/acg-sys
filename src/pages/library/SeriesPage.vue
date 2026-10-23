<script setup lang="ts">
import { reactive, ref } from 'vue'
import { useFactoryStore } from '../../stores/factory'
import { useAuthStore } from '../../stores/auth'
import type { ContentSeries } from '../../types'
import SeriesPicker from '../../components/SeriesPicker.vue'
import PageHeader from '../../components/PageHeader.vue'
import { useFieldValidation, required } from '../../composables/fieldValidation'
import { imageUrlError } from '../../services/series'
const store = useFactoryStore()
const auth = useAuthStore()
const id = ref('')
const busy = ref(false)
const error = ref('')
const form = reactive({ name: '', description: '', style: '', coverUrl: '', avatarUrl: '' })
const { vField, validateFields, resetValidation } = useFieldValidation()
function edit(row: ContentSeries) {
  id.value = row.id
  Object.assign(form, { name: row.name, description: row.description, style: row.style, coverUrl: row.coverUrl ?? '', avatarUrl: row.avatarUrl ?? '' })
  error.value = ''
  resetValidation()
}
async function save() {
  if (busy.value || !validateFields()) return
  busy.value = true; error.value = ''
  try { await store.saveSeries({ ...form }, id.value); id.value = '' }
  catch (cause) { error.value = cause instanceof Error ? cause.message : '保存失败' }
  finally { busy.value = false }
}
</script>
<template>
  <div class="page-stack">
    <PageHeader title="内容系列" description="视频与文章共用系列主题和风格。修改用于后续新任务，已有任务保留创建时的上下文。" />
    <SeriesPicker />
    <section v-for="row in store.db.series ?? []" :key="row.id" class="panel">
      <h2>{{ row.name }}</h2><p>{{ row.description }}</p><p>风格：{{ row.style }}</p>
      <router-link :to="{ path: '/tasks', query: { series: row.id } }">查看系列任务</router-link>
      <a-button v-if="auth.can('tasks.update')" @click="edit(row)">编辑</a-button>
    </section>
    <a-empty v-if="!store.db.series?.length" description="暂无系列，可创建明朝历史或体育评论等系列" />
    <a-modal :open="!!id" title="编辑系列" :confirm-loading="busy" @cancel="id = ''" @ok="save">
      <a-alert v-if="error" type="error" :message="error" />
      <label v-field="required(form.name, '系列名称') || (form.name.length > 100 ? '最多 100 字' : undefined)">系列名称<a-input v-model:value="form.name" /></label>
      <label v-field="required(form.description, '主题背景') || (form.description.length > 4000 ? '最多 4000 字' : undefined)">主题背景<a-textarea v-model:value="form.description" /></label>
      <label v-field="required(form.style, '统一风格') || (form.style.length > 500 ? '最多 500 字' : undefined)">统一风格<a-input v-model:value="form.style" /></label>
      <p>图片为可选项，仅支持 HTTP(S) 图片链接，暂不支持上传。清空链接可恢复默认外观。</p>
      <label v-field="imageUrlError(form.coverUrl)">封面图片 URL（可选）<a-input v-model:value="form.coverUrl" placeholder="https://example.com/cover.jpg" /></label>
      <label v-field="imageUrlError(form.avatarUrl)">头像图片 URL（可选）<a-input v-model:value="form.avatarUrl" placeholder="https://example.com/avatar.jpg" /></label>
    </a-modal>
  </div>
</template>
<style scoped>label { display:grid; gap:8px; margin-bottom:16px; }</style>
