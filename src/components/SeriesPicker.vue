<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { useFactoryStore } from '../stores/factory'
import { imageUrlError } from '../services/series'

const props = withDefaults(defineProps<{
  modelValue?: string
  createOnly?: boolean
}>(), { modelValue: undefined, createOnly: false })
const emit = defineEmits<{ 'update:modelValue': [value: string | undefined] }>()
const store = useFactoryStore()
const open = ref(false)
const busy = ref(false)
const error = ref('')
const form = reactive({ name: '', description: '', style: '', coverUrl: '', avatarUrl: '' })
const series = computed(() => store.db.series ?? [])

function update(value: string) {
  emit('update:modelValue', value || undefined)
}
function reset() {
  Object.assign(form, { name: '', description: '', style: '', coverUrl: '', avatarUrl: '' })
  error.value = ''
}
async function save() {
  if (busy.value) return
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
    const row = await store.saveSeries({
      name: form.name.trim(),
      description: form.description.trim(),
      style: form.style.trim(),
      coverUrl: form.coverUrl.trim() || null,
      avatarUrl: form.avatarUrl.trim() || null,
    })
    if (props.createOnly) emit('update:modelValue', row.id)
    else update(row.id)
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
  <div class="series-picker">
    <a-button v-if="createOnly" type="primary" @click="open = true; reset()">新建系列</a-button>
    <div v-else class="picker-row">
      <label for="series-picker-select">所属系列</label>
      <a-select id="series-picker-select" :value="modelValue" allow-clear placeholder="不加入系列" @change="update">
        <a-select-option v-for="row in series" :key="row.id" :value="row.id">{{ row.name }}</a-select-option>
      </a-select>
      <a-button type="link" @click="open = true; reset()">新建系列</a-button>
    </div>
    <a-modal v-model:open="open" title="新建系列" :confirm-loading="busy" @ok="save" @cancel="reset">
      <a-alert v-if="error" type="error" show-icon :message="error" />
      <div class="form-field"><label>系列名称</label><a-input v-model:value="form.name" placeholder="例如：明朝历史" /></div>
      <div class="form-field"><label>主题描述</label><a-textarea v-model:value="form.description" :rows="3" placeholder="描述系列持续关注的内容范围" /></div>
      <div class="form-field"><label>统一风格</label><a-input v-model:value="form.style" placeholder="例如：纪录片叙事、客观克制" /></div>
      <div class="form-field"><label>封面图片地址（可选）</label><a-input v-model:value="form.coverUrl" placeholder="https://..." /></div>
      <div class="form-field"><label>头像图片地址（可选）</label><a-input v-model:value="form.avatarUrl" placeholder="https://..." /></div>
      <p class="hint">当前支持 HTTP(S) 图片地址，暂不支持直接上传图片。</p>
    </a-modal>
  </div>
</template>

<style scoped>
.picker-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.picker-row label { color: #686579; font-size: 13px; }
.picker-row :deep(.ant-select) { min-width: 220px; }
.form-field { display: grid; gap: 8px; margin-bottom: 16px; }
.form-field label { color: #3d3951; font-size: 13px; font-weight: 600; }
.hint { color: #817b94; font-size: 12px; }
</style>
