import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import { isMockMode } from '../api/mode'
import { serverRequest } from '../api/session'
import { useAuthStore } from './auth'
import type { FactoryArticle, FactoryState, Series } from '../../apps/server/src/automation/engine'

export const automationDemoKey = 'factory-automation-demo-v1'
export const useAutomationIndex = defineStore('automation-index', () => {
  const auth = useAuthStore()
  const articles = ref<FactoryArticle[]>([])
  const series = ref<Series[]>([])
  const error = ref('')
  let epoch = 0
  watch(() => auth.session?.user?.id, () => { epoch++; articles.value = []; series.value = []; error.value = '' })
  function replace(value: { state: FactoryState; series: Series[] }) {
    epoch++
    articles.value = value.state.articles
    series.value = value.series
  }
  async function refresh() {
    const started = epoch
    try {
      const data = isMockMode
        ? JSON.parse(localStorage.getItem(automationDemoKey) || '{"state":{"articles":[]},"series":[]}')
        : await serverRequest<{ state: FactoryState; series: Series[] }>('/factory-automation')
      if (started === epoch) { replace(data); error.value = '' }
    } catch {
      if (started === epoch) { articles.value = []; series.value = []; error.value = '自动化文章索引加载失败，请检查后端或数据库迁移状态后刷新。' }
    }
  }
  return { articles, series, error, replace, refresh }
})
