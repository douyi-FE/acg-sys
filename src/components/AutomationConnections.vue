<script setup lang="ts">
import { computed, ref } from 'vue'
import { Button as AButton, FormItem as AFormItem, Input as AInput, Textarea as ATextarea, Collapse as ACollapse, CollapsePanel as ACollapsePanel, Popconfirm as APopconfirm, Space as ASpace, Alert as AAlert } from 'ant-design-vue'
import type { Connection } from '../../apps/server/src/automation/engine'

const props = defineProps<{ modelValue: string; publishing?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [string] }>()
const rows = computed<Connection[]>(() => {
  try { const data = JSON.parse(props.modelValue); return Array.isArray(data) ? data : [] } catch { return [] }
})
const errors = ref<Record<string, string>>({})
const json = ref('')
const importError = ref('')
const label = computed(() => props.publishing ? '发布目标' : '资料来源')
const definitions = computed(() => [
  { key: 'name', label: '名称', placeholder: props.publishing ? '我的文章发布服务' : '科技资讯来源', tip: '便于辨认此接入项的名称，由你自行命名。' },
  { key: 'baseUrl', label: '服务地址', placeholder: 'https://service.example.com', tip: '提供接口的服务根地址。向服务提供方或部署管理员获取；不是新闻网页地址，也不是平台登录网址。' },
  { key: 'path', label: '接口路径', placeholder: props.publishing ? '/articles' : '/sources', tip: '从服务接口文档或管理员处获取，以 / 开头。示例只是格式，不能直接用作真实平台接口。' },
  { key: 'credentialRef', label: '授权凭据引用', placeholder: '向管理员索取的引用名称', tip: '向管理员索取为你的用户配置的 credentialRef。仅填引用名称，不填密码、Token 或 API Key；地址和路径必须与后端授权配置匹配。' },
  ...(props.publishing ? [{ key: 'account', label: '发布账号标识', placeholder: '向发布服务管理员获取', tip: '发布服务识别目标账号的标识，不一定是昵称。向服务管理员获取，并与后端凭据绑定的 account 一致。' }] : []),
] as { key: keyof Connection; label: string; placeholder: string; tip: string }[])
function update(value: Connection[]) { emit('update:modelValue', JSON.stringify(value, null, 2)) }
function edit(index: number, key: keyof Connection, value: string) {
  const next = rows.value.map(row => ({ ...row }))
  next[index]![key] = value
  update(next)
}
function add() {
  update([...rows.value, { id: crypto.randomUUID(), name: '', baseUrl: '', path: '', credentialRef: '', ...(props.publishing ? { account: '' } : {}) }])
}
function validate() {
  errors.value = {}
  rows.value.forEach((row, index) => {
    for (const field of definitions.value) {
      const value = row[field.key]?.trim()
      if (!value) errors.value[`${index}.${field.key}`] = `请填写${field.label}`
      else if (field.key === 'baseUrl') {
        try { const url = new URL(value); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error() }
        catch { errors.value[`${index}.${field.key}`] = '请填写有效的 HTTP/HTTPS 地址，不要包含账号密码' }
      } else if (field.key === 'path' && (!value.startsWith('/') || value.startsWith('//'))) errors.value[`${index}.${field.key}`] = '接口路径应以单个 / 开头'
    }
  })
  return !Object.keys(errors.value).length
}
function importJson() {
  importError.value = ''
  try {
    const value: unknown = JSON.parse(json.value)
    if (!Array.isArray(value)) throw new Error()
    const ids = new Set<string>()
    const result = value.map(row => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error()
      for (const key of ['id', ...definitions.value.map(f => f.key)]) if (row[key] !== undefined && typeof row[key] !== 'string') throw new Error()
      const id = row.id || crypto.randomUUID()
      if (ids.has(id)) throw new Error()
      ids.add(id)
      return { id, name: row.name || '', baseUrl: row.baseUrl || '', path: row.path || '', credentialRef: row.credentialRef || '', ...(props.publishing ? { account: row.account || '' } : {}) }
    })
    update(result)
    errors.value = {}
  } catch { importError.value = '请填写对象组成的 JSON 数组，字段值须为字符串，ID 不能重复。导入失败，原配置已保留。' }
}
function exportJson() {
  const url = URL.createObjectURL(new Blob([props.modelValue], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url; link.download = props.publishing ? 'publish-targets.json' : 'research-sources.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
defineExpose({ validate })
</script>

<template>
  <div class="connections">
    <p v-if="!rows.length">{{ publishing ? '仅生成文章，暂不发布。需要对外发布时再添加目标；也可以审核后手动交付。' : '暂无资料来源。HTTP 热点与检索模式需要添加已授权的资料接口，原创模式不需要来源。' }}</p>
    <p v-if="publishing">当前支持通用 HTTP 发布服务，尚未提供微博等平台的直接登录发布。添加目标后，文章按所属系列的审核策略发布。</p>
    <section v-for="(row, index) in rows" :key="row.id" class="connection-card">
      <div class="connection-heading">
        <strong>{{ label }} {{ index + 1 }} · {{ row.name || '待填写' }}</strong>
        <a-popconfirm title="确认移除此配置？保存工作台后生效。" @confirm="update(rows.filter((_, i) => i !== index))">
          <a-button danger size="small">删除{{ label }}</a-button>
        </a-popconfirm>
      </div>
      <a-form-item v-for="field in definitions" :key="field.key" :label="field.label" :tooltip="field.tip" :extra="field.tip" :validate-status="errors[`${index}.${field.key}`] ? 'error' : undefined" :help="errors[`${index}.${field.key}`]">
        <a-input :value="row[field.key]" :aria-label="`${label}${index + 1}${field.label}`" :placeholder="field.placeholder" @update:value="edit(index, field.key, $event)" />
      </a-form-item>
    </section>
    <a-button @click="add">添加{{ label }}</a-button>
    <a-collapse>
      <a-collapse-panel key="json" :header="`${label}高级设置：JSON 导入 / 导出`">
        <p>仅供管理员或批量配置使用。导入替换当前草稿，点击工作台“保存自动化配置”后生效。内部 ID 缺省时自动生成。</p>
        <a-form-item :label="`${label} JSON`" :validate-status="importError ? 'error' : undefined" :help="importError">
          <a-textarea v-model:value="json" :aria-label="`${label} JSON`" :rows="6" placeholder="粘贴管理员提供的 JSON 数组" />
        </a-form-item>
        <a-space wrap>
          <a-popconfirm title="确认用导入内容替换当前接入草稿？" @confirm="importJson"><a-button>导入{{ label }}</a-button></a-popconfirm>
          <a-button @click="exportJson">导出{{ label }}</a-button>
        </a-space>
        <a-alert v-if="importError" type="error" :message="importError" />
      </a-collapse-panel>
    </a-collapse>
  </div>
</template>

<style scoped>
.connections { display: grid; gap: 16px; min-width: 0; margin-bottom: 24px; }
.connection-card { padding: 16px; border: 1px solid var(--line); border-radius: 8px; min-width: 0; }
.connection-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
</style>
