<script setup lang="ts">
import PageHeader from '../../components/PageHeader.vue'
import TaskCards from '../tasks/TaskCards.vue'
import SeriesBrowser from '../../components/SeriesBrowser.vue'
import { useFactoryStore } from '../../stores/factory'
import { isMockMode } from '../../api/mode'
const store = useFactoryStore()
</script>

<template>
  <main class="page-stack">
    <PageHeader
      title="视频工厂"
      eyebrow="VIDEO FACTORY"
      description="从灵感到制作包，让每一步创作进度清晰可见。"
    />
    <a-alert
      v-if="isMockMode"
      type="info"
      show-icon
      message="Mock 演示环境：流程、素材与结果为模拟数据，不会生成真实视频。"
    />
    <SeriesBrowser :items="store.db.tasks.filter(task => task.kind === 'video')" unit="个视频项目" create-kind="video">
      <template #default="{ series }"><TaskCards :key="series" video-only :series-filter="series" /></template>
    </SeriesBrowser>
  </main>
</template>
