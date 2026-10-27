<script setup lang="ts">
import { computed, ref } from 'vue'
import type { VideoTask } from '../types'
import { useFactoryStore } from '../stores/factory'
import { isMockMode } from '../api/mode'
import AuthorizedAsset from './AuthorizedAsset.vue'
import SafeMarkdown from './SafeMarkdown.vue'

const props = withDefaults(defineProps<{
  task: VideoTask
  dirty?: boolean
  displayMode?: 'full' | 'core'
}>(), { displayMode: 'full' })
const store = useFactoryStore()
const mockVideoError = ref(false)
const mockVideoUrl = '/mock-assets/f2f33158052b4d898f47826dcd166892.mp4'
const articles = computed(() => store.db.articles.filter((article) => article.taskId === props.task.id))
// Only registered assets associated with this task (directly or via its execution).
// Never interpret provider URLs or stage output strings as media.
const assets = computed(() =>
  store.db.assets.filter(
    (asset) =>
      asset.taskId === props.task.id ||
      (!asset.taskId &&
        !!asset.executionId &&
        store.db.executions?.some((run) => run.id === asset.executionId && run.taskId === props.task.id)),
  ),
)
const videoAssets = computed(() => assets.value.filter((asset) => asset.type === '视频'))
const illustrations = computed(() => assets.value.filter(asset => asset.type === '图片'))
// Real tasks may have no independent article record; only text deliverables are body material.
const articleBodies = computed(() => assets.value.filter(asset => asset.type === '文章'))
</script>

<template>
  <section
    id="review-preview"
    class="panel review-preview"
    :class="`display-${props.displayMode}`"
    data-testid="task-review-preview"
    aria-labelledby="review-heading"
  >
    <header v-if="displayMode === 'full'" class="review-header">
      <div>
        <span class="eyebrow">REVIEW PREVIEW</span>
        <h2 id="review-heading">审核内容预览</h2>
        <p>已保存版本 · {{ task.id }}</p>
      </div>
      <span
        class="status-badge"
        :class="task.approved ? 'status-success' : 'status-reviewing'"
        >{{ task.approved ? '已通过' : '尚未通过' }}</span
      >
    </header>
    <h2 v-else id="review-heading">{{ task.title }}</h2>
    <div v-if="displayMode === 'full' && task.kind === 'article'" class="review-meta">
      <span>当前阶段 {{ task.stages[task.stageIndex]?.name || '暂无阶段' }}</span
      ><span>更新于 {{ task.updatedAt }}</span
      ><span>状态：{{ task.approved ? '已通过' : '尚未通过' }}</span>
    </div>
    <p
      v-if="isMockMode && task.kind === 'article'"
      class="notice"
    >
      Mock 演示内容，不代表真实生成媒体或已核实事实。
    </p>
    <p v-if="displayMode === 'full' && task.kind === 'article'" class="saved-note">仅展示已保存内容；编辑器中的未保存草稿不包含在本预览中。</p>
    <p
      v-if="displayMode === 'full' && dirty"
      role="alert"
      class="notice"
    >
      有未保存修改：下方仍为已保存版本，请保存或放弃修改后再审核。
    </p>
    <p v-if="displayMode === 'full' && task.kind === 'article'">
      审核状态：{{ task.approved ? '已通过' : '尚未通过' }}；{{
        task.quality ? '请结合当前质量检查与安全核验结果审核' : '当前内容尚无有效质量评分，需重新质检'
      }}。内容修改后旧审核结论失效。
    </p>

    <template v-if="task.kind === 'article'">
      <div v-if="!isMockMode && !articles.length && articleBodies.length" aria-label="文章正文">
        <AuthorizedAsset v-for="body in articleBodies" :id="body.id" :key="body.id" :name="body.name" />
      </div>
      <p
        v-if="!articles.length && (isMockMode || !articleBodies.length)"
        role="status"
        class="review-empty"
      >
        关联文章全文不可用；不会以任务脚本、摘要或阶段输出替代正文。
      </p>
      <article
        v-for="article in articles"
        :key="article.id"
        class="editorial-article"
      >
        <header class="article-header">
          <p v-if="displayMode === 'full'" class="article-meta">
            {{ article.platform }} · {{ article.status }} · 保存时间 {{ article.updatedAt }}
          </p>
          <h3>{{ article.title || '尚未保存标题' }}</h3>
          <div v-if="displayMode === 'full'" class="article-tools">
            <span>文章 {{ article.id }}</span
            ><RouterLink
              :to="{ path: `/articles/${encodeURIComponent(article.id)}`, query: { reviewTask: task.id } }"
              >打开文章与事实核验</RouterLink
            >
          </div>
        </header>
        <SafeMarkdown
          v-if="article.body.trim()"
          :source="article.body"
          :title="article.title"
          data-testid="article-full-body"
        />
        <p
          v-else
          role="status"
        >
          已保存正文为空，请在文章编辑器补充正文。
        </p>
        <aside v-if="displayMode === 'full'" class="safety-summary">
          <h4>安全核验（已保存）</h4>
          <p v-if="!article.safety.length">暂无已保存核验结果。</p>
          <p
            v-for="(check, index) in article.safety"
            :key="index"
          >
            <strong>{{ check.name }} · {{ check.status }}</strong
            ><br />{{ check.reason }}
          </p>
        </aside>
      </article>
      <p v-if="!assets.some((asset) => asset.type === '图片')">
        暂无已登记配图；纯文字文章无需配图。正文中的外部图片地址仅按文字展示，不自动加载。
      </p>
    </template>
    <template v-else-if="task.kind === 'video'">
      <section
        class="video-review-hero"
        data-testid="video-review-preview"
        aria-label="视频预览"
      >
        <div class="video-review-heading">
          <div>
            <h3>视频预览</h3>
            <p v-if="displayMode === 'full' && !isMockMode" class="saved-note">请核对本任务已登记的实际视频资产。</p>
          </div>
          <span v-if="videoAssets.length" class="video-count">{{ videoAssets.length }} 个视频资产</span>
        </div>
        <template v-if="!isMockMode && videoAssets.length">
          <article v-for="asset in videoAssets" :key="asset.id" class="video-preview-card">
            <h4>{{ asset.name }}</h4>
            <p v-if="displayMode === 'full'" class="article-meta">{{ asset.id }} · {{ asset.createdAt }}</p>
            <AuthorizedAsset :id="asset.id" :name="asset.name" />
          </article>
        </template>
        <div v-else-if="isMockMode" data-testid="mock-video-preview">
          <p class="notice">用户提供的 Mock 示例视频，非当前任务生成；仅用于预览与审核交互演示，不代表任务已完成。</p>
          <div v-if="!mockVideoError" class="mock-video-frame">
            <video :src="mockVideoUrl" controls playsinline preload="metadata"
              aria-label="Mock 示例视频" @error="mockVideoError = true" />
          </div>
          <p v-else role="alert">项目内 Mock 示例视频不可用或格式不支持；不会替换为其他视频。</p>
        </div>
        <p v-else class="notice">
          暂无可播放的实际视频资产。当前不能以脚本、分镜或占位视频替代人工审核依据。
        </p>
      </section>
    </template>
    <section
      v-if="displayMode === 'core' && task.kind === 'article' && illustrations.length"
      class="article-illustrations"
      aria-label="文章配图"
    >
      <h3>文章配图</h3>
      <template v-for="asset in illustrations" :key="asset.id">
        <AuthorizedAsset v-if="!isMockMode" :id="asset.id" :name="asset.name" />
        <figure v-else class="article-illustration">
          <img :src="asset.url" :alt="asset.name" />
          <figcaption>{{ asset.name }}</figcaption>
        </figure>
      </template>
    </section>
  </section>
</template>

<style scoped>
.panel.review-preview {
  min-width: 0;
  overflow-wrap: anywhere;
  scroll-margin-top: 24px;
  padding: 28px clamp(18px, 4vw, 52px);
  border: 1px solid #cdc7e6;
  border-radius: 16px;
  background: #fff;
  box-shadow: 0 4px 18px #3026570a;
}
.video-review-hero {
  max-width: 920px;
  margin: 12px auto 16px;
  padding: 12px;
  border: 2px solid #635bdb;
  border-radius: 16px;
  background: linear-gradient(135deg, #f5f2ff, #fff);
  box-shadow: 0 8px 28px #635bdb1a;
}
.video-review-heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}
.video-review-hero h3 {
  margin: 6px 0;
  font-size: clamp(20px, 3vw, 28px);
}
.video-count {
  flex: 0 0 auto;
  padding: 6px 10px;
  border-radius: 999px;
  background: #635bdb;
  color: #fff;
  font-size: 12px;
}
.video-preview-card {
  margin-top: 18px;
  padding: 16px;
  border: 1px solid #dcd7f6;
  border-radius: 12px;
  background: #fff;
}
.video-preview-card h4 {
  margin: 0 0 4px;
}
.review-header {
  align-items: flex-start;
  display: flex;
  justify-content: space-between;
  gap: 20px;
  max-width: 920px;
  margin: 0 auto 12px;
}
.review-header h2 {
  margin: 6px 0 4px;
  font-size: clamp(21px, 3vw, 30px);
  letter-spacing: -0.04em;
}
.review-header p,
.review-meta {
  color: #858797;
  font-size: 12px;
  margin: 0;
}
.review-meta {
  border-bottom: 1px solid #eeeef3;
  border-top: 1px solid #eeeef3;
  display: flex;
  flex-wrap: wrap;
  gap: 8px 24px;
  max-width: 920px;
  margin: 0 auto 24px;
  padding: 12px 0;
}
.review-preview > p,
.review-preview > h3,
.review-preview > details,
.review-preview > article {
  max-width: 920px;
  margin-left: auto;
  margin-right: auto;
}
.review-preview article {
  min-width: 0;
  border-top: 1px solid #eeedf5;
  padding: 20px 0;
}
.review-preview p {
  line-height: 1.8;
}
.saved-note {
  color: #777889;
  font-size: 12px;
}
.notice {
  color: #93621b;
}
.review-preview h3 {
  margin-top: 28px;
}
.review-preview :deep(.authorized-asset) {
  background: #fafafd;
  border: 1px solid #ecebf2;
  border-radius: 12px;
  padding: 16px;
}
.review-preview :deep(video) {
  width: auto;
  height: auto;
  max-width: 100%;
  max-height: min(72vh, 720px);
  background: #181824;
  border-radius: 10px;
  object-fit: contain;
}
.mock-video-frame {
  display: flex;
  justify-content: center;
  align-items: center;
  width: 100%;
  min-height: 0;
  overflow: hidden;
  border-radius: 10px;
  background: #181824;
}
.review-preview :deep(.video-review-hero .mock-video-frame video) {
  max-height: min(40vh, 360px);
}
.review-preview > .editorial-article {
  max-width: 760px;
  padding: 36px 0;
  margin-top: 32px;
}
.article-header {
  margin-bottom: 32px;
}
.article-header h3 {
  font-size: clamp(24px, 3vw, 36px);
  line-height: 1.35;
  letter-spacing: -0.03em;
  margin: 12px 0 20px;
}
.article-meta,
.article-tools {
  font-size: 12px;
  color: #777889;
}
.article-tools {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 24px;
  justify-content: space-between;
}
.safety-summary {
  margin-top: 40px;
  padding: 20px;
  background: #f8f8fb;
  border: 1px solid var(--line);
  border-radius: 10px;
  font-size: 13px;
  color: #676879;
}
.safety-summary h4 {
  margin: 0 0 16px;
  color: var(--ink);
}
.article-illustrations {
  max-width: 920px;
  margin: 28px auto 0;
}
.article-illustration {
  margin: 16px 0;
}
.article-illustration img {
  display: block;
  width: min(100%, 760px);
  max-height: 420px;
  margin: 0 auto;
  object-fit: contain;
  border-radius: 12px;
  background: #f4f2fb;
}
.article-illustration figcaption {
  margin-top: 8px;
  color: #777889;
  font-size: 12px;
  text-align: center;
}
.review-empty {
  padding: 24px;
  border: 1px dashed var(--line);
  border-radius: 10px;
  color: #777889;
  font-size: 13px;
}
@media (max-width: 600px) {
  .panel.review-preview {
    padding: 20px 16px;
  }
  .review-header {
    flex-direction: column;
    gap: 10px;
  }
  .review-meta {
    gap: 7px 14px;
  }
  .video-review-hero {
    padding: 16px;
  }
  .video-review-heading {
    flex-direction: column;
  }
  .review-preview :deep(video) {
    max-height: min(68vh, 560px);
  }
}
</style>
