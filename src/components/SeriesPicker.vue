<script setup lang="ts">
import { computed, reactive, ref, useId } from 'vue'
import { useFieldValidation, textField } from '../composables/fieldValidation'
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
const fieldId = useId()
const { vField, validateFields, resetValidation } = useFieldValidation()
const form = reactive({ name: '', description: '', style: '', coverUrl: '', avatarUrl: '' })
const series = computed(() => store.db.series ?? [])

function update(value: string) {
  emit('update:modelValue', value || undefined)
}
function reset() {
  Object.assign(form, { name: '', description: '', style: '', coverUrl: '', avatarUrl: '' })
  error.value = ''
  resetValidation()
}
async function save() {
  if (busy.value || !validateFields()) return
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
  <div class="series-picker" :class="{ 'series-create': createOnly }">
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
      <div v-field="textField(form.name, '系列名称', 100)" class="form-field"><label :for="`${fieldId}-name`">系列名称</label><a-input :id="`${fieldId}-name`" v-model:value="form.name" placeholder="例如：明朝历史" /></div>
      <div v-field="textField(form.description, '主题背景', 4000)" class="form-field"><label :for="`${fieldId}-description`">主题背景</label><a-textarea :id="`${fieldId}-description`" v-model:value="form.description" :rows="3" placeholder="描述系列持续关注的内容范围" /></div>
      <div v-field="textField(form.style, '统一风格', 500)" class="form-field"><label :for="`${fieldId}-style`">统一风格</label><a-input :id="`${fieldId}-style`" v-model:value="form.style" placeholder="例如：纪录片叙事、客观克制" /></div>
      <div v-field="imageUrlError(form.coverUrl)" class="form-field"><label :for="`${fieldId}-cover`">封面图片 URL（可选）</label><a-input :id="`${fieldId}-cover`" v-model:value="form.coverUrl" placeholder="https://..." /></div>
      <div v-field="imageUrlError(form.avatarUrl)" class="form-field"><label :for="`${fieldId}-avatar`">头像图片 URL（可选）</label><a-input :id="`${fieldId}-avatar`" v-model:value="form.avatarUrl" placeholder="https://..." /></div>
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
