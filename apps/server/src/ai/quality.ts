import { AiError } from './transport'
import { record } from './mapping'

export const dimensions: Record<string, string[]> = {
  SCRIPT: ['剧情结构', '逻辑性', '吸引力', '人物塑造', '主题契合', 'AI可生成性'],
  STORYBOARD: ['故事覆盖', '镜头叙事', '时空连续性', '角色一致性', '节奏时长', '生成可执行性'],
  ARTICLE_REVIEW: ['内容结构', '真实性与来源（仅AI评估非事实核验）', '吸引力', '逻辑性', '主题契合', '表达质量'],
}
const score = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100
export function aggregateQuality(reviews: (ReturnType<typeof parseQuality> & { modelId: string })[], threshold: number, names: string[]) {
  if (!reviews.length) throw new AiError('QUALITY_REVIEWS_REQUIRED')
  const mean = (values: number[]) => Math.round(values.reduce((a, b) => a + b, 0) / values.length * 100) / 100
  return {
    ...parseQuality({
      score: mean(reviews.map(r => r.score)),
      criteria: names.map(name => ({ name, score: mean(reviews.map(r => r.criteria.find(c => c.name === name)!.score)),
        reason: reviews.map(r => `${r.modelId}: ${r.criteria.find(c => c.name === name)!.reason}`).join('\n') })),
      suggestions: reviews.flatMap(r => r.suggestions),
    }, threshold, names),
    aggregation: 'arithmetic-mean', reviews,
  }
}
export function parseQuality(value: unknown, threshold: number, names: string[]) {
  if (!record(value) || !score(value.score) || !score(threshold) || !Array.isArray(value.criteria) ||
    value.criteria.length !== names.length || !Array.isArray(value.suggestions) ||
    !value.suggestions.every(s => typeof s === 'string')) throw new AiError('INVALID_QUALITY_RESPONSE')
  const criteria = names.map(name => {
    const matches = (value.criteria as unknown[]).filter(c => record(c) && c.name === name)
    const c = matches[0]
    if (matches.length !== 1 || !record(c) || !score(c.score) || typeof c.reason !== 'string' || !c.reason.trim())
      throw new AiError('INVALID_QUALITY_RESPONSE')
    return { name, score: c.score, reason: c.reason, passed: c.score >= threshold }
  })
  return { score: value.score, threshold, passed: value.score >= threshold, criteria,
    suggestions: value.suggestions as string[], source: 'AI', evaluatedAt: new Date().toISOString() }
}
