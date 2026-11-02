<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { Button as AButton } from 'ant-design-vue'
import zhCN from 'ant-design-vue/es/locale/zh_CN'
import { useFactoryStore } from './stores/factory'
import { useAuthStore } from './stores/auth'
import UnavailablePage from './pages/auth/UnavailablePage.vue'
import { useRouter } from 'vue-router'
import { developmentOnly, isMockMode, switchDevelopmentMode } from './api/mode'
const router = useRouter()
const auth = useAuthStore()
const store = useFactoryStore()
const online = ref(navigator.onLine)
const devBannerStorageKey = 'acg-dev-banner-collapsed'
const devBannerCollapsed = ref(sessionStorage.getItem(devBannerStorageKey) === '1')
function setDevBannerCollapsed(collapsed: boolean) {
  devBannerCollapsed.value = collapsed
  sessionStorage.setItem(devBannerStorageKey, collapsed ? '1' : '0')
}
const updateNetwork = () => {
  online.value = navigator.onLine
}
onMounted(() => {
  auth.load().then(() => {
    if (!auth.mustChangePassword && auth.can('workspace.read')) return store.init()
  }).catch(() => undefined)
  window.addEventListener('online', updateNetwork)
  window.addEventListener('offline', updateNetwork)
})
onUnmounted(() => {
  window.removeEventListener('online', updateNetwork)
  window.removeEventListener('offline', updateNetwork)
})
</script>
<template>
  <a-config-provider
    :locale="zhCN"
    :auto-insert-space-in-button="false"
    :theme="{ token: { colorPrimary: '#635bdb', borderRadius: 8, fontFamily: 'inherit' } }"
  >
    <div v-if="developmentOnly && !devBannerCollapsed" class="development-banner" role="status" data-testid="development-mode">
      <strong>{{ isMockMode ? 'DEVELOPMENT DEMO · Mock 模拟数据 · 免登录 / 全部本地权限' : 'DEVELOPMENT REAL · 真实后端 / 必须登录' }}</strong>
      <span>{{ isMockMode ? '不连接真实业务 API，不代表真实生成或发布成功。' : '服务失败不会伪造成功；可主动切换隔离的演示工作区。' }}</span>
      <div class="development-banner-actions">
        <a-button size="small" @click="switchDevelopmentMode(isMockMode ? 'real' : 'demo')">{{ isMockMode ? '切换真实模式' : '选择 Mock 演示' }}</a-button>
        <a-button size="small" type="text" class="development-banner-close" aria-label="收起开发模式提示" title="收起提示条" @click="setDevBannerCollapsed(true)">✕</a-button>
      </div>
    </div>
    <button
      v-else-if="developmentOnly"
      type="button"
      class="development-banner-trigger"
      data-testid="development-mode-trigger"
      aria-label="展开开发模式提示"
      :title="isMockMode ? '展开开发模式提示（当前：Mock 演示）' : '展开开发模式提示（当前：真实后端）'"
      @click="setDevBannerCollapsed(false)"
    >
      <span class="trigger-dot" :class="{ 'is-real': !isMockMode }" />
      <span class="trigger-icon">⚙</span>
    </button>
    <div
      v-if="!online"
      class="network-banner"
      role="alert"
    >
      网络连接已断开 · 本地编辑仍可使用，外部媒体等待重新连接。
    </div>
    <div
      v-if="store.error"
      class="network-banner error-banner"
      role="alert"
    >
      {{ store.error }}
      <a-button
        size="small"
        @click="store.refresh().catch(() => undefined)"
        >重试加载</a-button
      >
    </div>
    <UnavailablePage v-if="auth.error && router.currentRoute.value.path !== '/unavailable'" />
    <main v-else-if="!isMockMode && !auth.ready && !router.currentRoute.value.matched.length" class="startup-loading" role="status">
      <h1>正在连接应用</h1>
      <p>正在检查后端与会话。服务不可用时将显示离线状态，不会切换到模拟数据。</p>
    </main>
    <router-view v-else />
  </a-config-provider>
</template>
<style scoped>
.startup-loading { padding: 64px 32px; max-width: 760px; margin: auto; }
.development-banner { position: sticky; top: 0; z-index: 90; display: flex; flex-wrap: wrap; gap: 12px; align-items: center; padding: 12px 20px; background: #fff3cd; color: #664d03; border-bottom: 2px solid #dca600; }
.development-banner-actions { display: inline-flex; align-items: center; gap: 8px; margin-left: auto; }
.development-banner-close { color: #664d03; font-weight: 600; }
.development-banner-trigger {
  position: fixed;
  top: 12px;
  right: 0;
  z-index: 95;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px 6px 12px;
  background: #fff3cd;
  color: #664d03;
  border: 1px solid #dca600;
  border-right: none;
  border-radius: 999px 0 0 999px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12);
  cursor: pointer;
  font-size: 14px;
  line-height: 1;
}
.development-banner-trigger:hover { background: #ffe69c; }
.trigger-dot { width: 8px; height: 8px; border-radius: 50%; background: #d97706; }
.trigger-dot.is-real { background: #16a34a; }
.trigger-icon { font-size: 14px; }
</style>
