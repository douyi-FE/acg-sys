<script setup lang="ts">
import { computed } from 'vue'
import { Card as ACard } from 'ant-design-vue'
import type { QualityResult } from '../types'
const props = defineProps<{ quality?: QualityResult | null; title: string }>()
const criteria = computed(() => props.quality?.criteria ?? [])
const valid = (score: number) => typeof score === 'number' && Number.isFinite(score) && score >= 0 && score <= 100
function point(index: number, score: number) {
  const angle = index * Math.PI * 2 / criteria.value.length - Math.PI / 2
  return `${180 + Math.cos(angle) * score},${150 + Math.sin(angle) * score}`
}
const complete = computed(() => criteria.value.length >= 3 && criteria.value.every(c => valid(c.score)))
const polygon = (score?: number) => criteria.value.map((c, i) => point(i, score ?? c.score)).join(' ')
</script>

<template>
  <a-card :title="title" size="small" class="quality-radar">
    <template v-if="quality">
      <a-space wrap>
        <a-tag>{{ quality.source ?? '历史结果（来源未记录）' }}</a-tag>
        <strong>综合分 {{ quality.score }} / 100</strong>
        <span>配置阈值 {{ quality.threshold }}</span>
        <a-tag :color="quality.passed ? 'success' : 'error'">{{ quality.passed ? '通过' : '未通过' }}</a-tag>
      </a-space>
      <p>综合分独立决定门禁；维度用于诊断。AI 评估不等于事实核验，Mock 仅为演示。</p>
      <template v-if="quality.reviews?.length">
        <p>聚合方式：所有评审总分及各维度分别取算术平均；以下保留独立评审证据。</p>
        <details v-for="review in quality.reviews" :key="review.modelId">
          <summary>{{ review.modelId }} · 综合分 {{ review.score }}</summary>
          <p v-for="criterion in review.criteria" :key="criterion.name">{{ criterion.name }}：{{ criterion.score }} — {{ criterion.reason }}</p>
        </details>
      </template>
      <svg v-if="criteria.length >= 3" viewBox="0 0 360 310" role="img" :aria-label="`${title}，维度范围0至100；数值及理由见下表`">
        <title>{{ title }}：0–100 分雷达图</title>
        <polygon v-for="tick in [20, 40, 60, 80, 100]" :key="tick" :points="polygon(tick)" fill="none" stroke="#d9d9d9" />
        <text v-for="tick in [0, 20, 40, 60, 80, 100]" :key="`label-${tick}`" x="183" :y="150 - tick" font-size="10">{{ tick }}</text>
        <g v-for="(c, i) in criteria" :key="c.name">
          <line x1="180" y1="150" :x2="point(i, 100).split(',')[0]" :y2="point(i, 100).split(',')[1]" stroke="#d9d9d9" />
          <text :x="point(i, 120).split(',')[0]" :y="point(i, 120).split(',')[1]" text-anchor="middle" font-size="11">{{ c.name }}</text>
        </g>
        <polygon v-if="complete" :points="polygon()" fill="#1677ff" fill-opacity=".18" stroke="#1677ff" stroke-width="2" />
      </svg>
      <a-alert v-if="!complete" type="info" message="维度评分缺失或不完整，未补零或绘制评分多边形。" />
      <a-collapse :bordered="false">
      <a-collapse-panel key="criteria" header="维度分数与评估理由">
      <a-table :data-source="criteria" :pagination="false" size="small" row-key="name"
        :columns="[{ title: '维度', dataIndex: 'name' }, { title: '分数', key: 'score' }, { title: '理由', dataIndex: 'reason' }]">
        <template #bodyCell="{ column, record }"><template v-if="column.key === 'score'">{{ valid(record.score) ? record.score : '未评估' }}</template></template>
      </a-table>
      </a-collapse-panel>
      </a-collapse>
      <p v-for="suggestion in quality.suggestions" :key="suggestion">{{ suggestion }}</p>
    </template>
    <a-empty v-else description="尚未评估，或内容修改后评分已失效" />
  </a-card>
</template>

<style scoped>
.quality-radar { margin-bottom: 16px; }
svg { display: block; width: 100%; max-width: 420px; margin: auto; }
p { color: #595959; }
</style>
