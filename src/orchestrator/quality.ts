import type { Database, QualityResult, VideoTask } from '../types'

export const qualityDimensions: Record<string, string[]> = {
  SCRIPT: ['剧情结构', '逻辑性', '吸引力', '人物塑造', '主题契合', 'AI可生成性'],
  STORYBOARD: ['故事覆盖', '镜头叙事', '时空连续性', '角色一致性', '节奏时长', '生成可执行性'],
  ARTICLE_REVIEW: ['内容结构', '真实性与来源（仅AI评估非事实核验）', '吸引力', '逻辑性', '主题契合', '表达质量'],
}
export const mandatoryQuality = (key: string) => key in qualityDimensions

export class QualityGate {
  evaluate(
    db: Database,
    stageId: string,
    score: number,
    kind: VideoTask['kind'],
    provider = 'Mock',
  ): QualityResult {
    if (stageId === 'QA') throw new Error('视频最终 QA 仅技术检查与人工审核，不进行 AI 评分')
    if (provider !== 'Mock') throw new Error('真实评分必须调用后端 LLM 阶段评估接口，禁止使用 Mock 模板')
    const config = db.qualityConfigs?.find((c) => c.stageId === stageId && c.enabled !== false)
    const threshold = config?.threshold ?? db.settings.threshold
    if (![threshold, score].every((v) => Number.isFinite(v) && v >= 0 && v <= 100))
      throw new Error('质量分数和门限必须在 0–100')
    const passed = score >= threshold
    const names =
      (config?.criteria?.length ? config.criteria : qualityDimensions[stageId]) ??
      (kind === 'video'
        ? ['人物一致性', '画面质量', '动作自然度', '连续性', 'Prompt遵循']
        : ['事实', '风险', '结构', '原创声明'])
    return {
      score,
      threshold,
      passed,
      source: 'Mock',
      criteria: names.map((name, index) => ({
        name: `${provider} ${name}`,
        score: [92, 87, 94, 89, 91, 86][index % 6]!,
        passed: [92, 87, 94, 89, 91, 86][index % 6]! >= threshold,
        reason: `${name}：Mock 独立维度样例，未分析内容、检查真实媒体或核验事实，需真实评估及人工核验`,
      })),
      suggestions: passed ? [] : [`${provider} 评分未达到门限，请修改内容后重试`],
    }
  }
}
export const qualityGate = new QualityGate()
