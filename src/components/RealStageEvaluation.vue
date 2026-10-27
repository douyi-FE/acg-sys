<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Card as ACard } from 'ant-design-vue'
import { useFactoryStore } from '../stores/factory'
import { useAuthStore } from '../stores/auth'
import { serverRequest } from '../api/session'
import type { VideoTask } from '../types'
const props = defineProps<{ task: VideoTask }>()
const emit = defineEmits<{ state: [value: { dirty: boolean; busy: boolean }] }>()
const store = useFactoryStore()
const auth = useAuthStore()
const permissionReason = computed(() => !auth.can('tasks.update') ? '缺少 tasks.update 权限，不能保存材料或评估。'
  : !auth.can('executions.create') ? '缺少 executions.create 执行权限：可以保存材料，但不能调用模型评估。' : '')
const script = ref('')
const shots = ref('[]')
const modelIds = ref<string[]>([])
const stageId = ref('')
const models = ref<{ id: string; name: string }[]>([])
const busy = ref(false)
const error = ref('')
const notice = ref('')
watch(() => [props.task.id, props.task.script, JSON.stringify(props.task.shots)], () => {
  script.value = props.task.script
  shots.value = JSON.stringify(props.task.shots, null, 2)
}, { immediate: true })
const options = computed(() => (store.db.pipelines ?? []).flatMap(p => p.stages)
  .filter(s => (props.task.kind === 'article' ? ['ARTICLE_REVIEW'] : ['SCRIPT', 'STORYBOARD']).includes(s.key) &&
    store.db.qualityConfigs?.some(c => c.stageId === s.id && c.enabled !== false))
  .map(s => ({ value: s.id, label: `${s.name} · ${s.id}` })))
async function run(action: 'models' | 'save' | 'evaluate') {
  if (busy.value) return
  if ((action === 'save' && !auth.can('tasks.update')) || (action === 'evaluate' && permissionReason.value)) {
    error.value = permissionReason.value
    return
  }
  busy.value = true; error.value = ''; notice.value = ''
  try {
    if (action === 'models') models.value = await serverRequest('/llm/models')
    if (action === 'save') {
      await serverRequest(`/tasks/${encodeURIComponent(props.task.id)}/quality/content`, 'POST', {
        script: script.value, shots: props.task.kind === 'article' ? [] : JSON.parse(shots.value),
      })
      await store.refresh()
      notice.value = '评估材料已保存，旧评分已失效；这不会生成视频。'
    }
    if (action === 'evaluate') {
      await serverRequest(`/tasks/${encodeURIComponent(props.task.id)}/quality/evaluate`, 'POST', { stageId: stageId.value, modelIds: modelIds.value }, AbortSignal.timeout(240_000))
      await store.refresh()
      notice.value = '真实 AI 阶段评估已保存，不代表事实核验或完整视频编排完成。'
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
    if (action === 'evaluate') await store.refresh().catch(() => {})
  }
  finally { busy.value = false }
}
const dirty = computed(() => script.value !== props.task.script || shots.value !== JSON.stringify(props.task.shots, null, 2))
watch([dirty, busy], () => emit('state', { dirty: dirty.value, busy: busy.value }), { immediate: true })
</script>

<template>
  <a-card title="真实阶段评估" size="small">
    <a-alert type="info" message="仅评审文字：独立选择 1–3 个模型，与生成模型分开；总分和每个维度均取算术平均，总分与服务端阈值比较。任一评审失败即不通过。图片视觉评审未接入，视频仅人工审核。" />
    <a-alert v-if="!options.length" type="warning" show-icon message="未配置：需要 SCRIPT / STORYBOARD（图文为 ARTICLE_REVIEW）阶段及启用的质量阈值配置。不会使用模拟评分。" />
    <a-alert v-if="error" type="error" :message="error" show-icon />
    <a-alert v-if="permissionReason" type="warning" :message="permissionReason" show-icon />
    <p>发现模型不代表已确认文字能力。旧版 Ollama 若缺少 capabilities，请升级后重试。评审在当前服务进程内串行限载，忙碌时可稍后重试。</p>
    <a-alert v-if="notice" type="success" :message="notice" show-icon />
    <a-form layout="vertical">
      <a-form-item :label="task.kind === 'article' ? '待评估文章正文' : '待评估故事脚本'">
        <a-textarea v-model:value="script" :rows="5" :disabled="busy" />
      </a-form-item>
      <a-form-item v-if="task.kind === 'video'" label="分镜 JSON 数组（每项需 description、start、end）">
        <a-textarea v-model:value="shots" :rows="4" :disabled="busy" />
      </a-form-item>
      <a-space wrap>
        <a-button :disabled="busy || !auth.can('tasks.update') || !script.trim()" @click="run('save')">保存评估材料并使旧评分失效</a-button>
        <a-button :disabled="busy || !auth.can('models.read')" @click="run('models')">加载真实评估模型</a-button>
      </a-space>
      <a-form-item label="已配置阶段"><a-select v-model:value="stageId" :options="options" :disabled="busy" /></a-form-item>
      <a-form-item label="独立文字评审模型（最多 3 个）"><a-select v-model:value="modelIds" mode="multiple" :options="models.map(m => ({ value: m.id, label: m.name }))" :disabled="busy" /></a-form-item>
      <a-button type="primary" :loading="busy" :disabled="busy || !!permissionReason || dirty || !stageId || !modelIds.length || modelIds.length > 3" @click="run('evaluate')">评估已保存内容</a-button>
    </a-form>
  </a-card>
</template>
