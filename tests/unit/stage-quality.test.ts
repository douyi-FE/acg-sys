import { describe, expect, it } from 'vitest'
import { createSeed, createTask } from '../../src/services/seed'
import { advanceTask, evaluateMockReview, reviewActionReason, invalidateReview, restartTask } from '../../src/services/pipeline'
import { qualityGate } from '../../src/orchestrator/quality'
import type { VideoRequest } from '../../src/types'
const request: VideoRequest = { title: '质量', theme: '故事', type: '短剧', ratio: '1:1', duration: 30, platform: '本地', style: '写实', characters: '', modelId: 'minimax-h3', workflowId: 'minimax-video-v1', scenario: 'normal' }
function setup() {
  const db = createSeed(), task = createTask(request)
  db.settings.stageDuration = 1; db.settings.autoRetry = false
  const time = Date.parse(task.createdAt)
  return { db, task, tick: (n = 20) => { for (let i = 0; i < n; i++) advanceTask(db, task, time + i) } }
}
describe('独立阶段门禁', () => {
  it('旧 Mock 审核缺评分允许驳回，显式补评保留状态、内容及历史并产生六维示例', () => {
    const { db, task, tick } = setup()
    tick()
    for (const s of task.stages) if (['SCRIPT', 'STORYBOARD'].includes(s.key)) delete s.quality
    const script = task.script
    expect(reviewActionReason(db, task, 'approve')).toBeUndefined()
    expect(reviewActionReason(db, task, 'reject')).toBeUndefined()
    expect(() => evaluateMockReview(db, task, 'stale', Date.now())).toThrow('已变化')
    evaluateMockReview(db, task, task.updatedAt, Date.now())
    expect(task.status).toBe('REVIEWING')
    expect(task.approved).toBe(false)
    expect(task.script).toBe(script)
    expect(reviewActionReason(db, task, 'approve')).toBeUndefined()
    expect(task.stages[0]?.quality).toMatchObject({ source: 'Mock' })
    expect(task.stages[0]?.quality?.criteria).toHaveLength(6)
    expect(reviewActionReason(db, task, 'approve', { available: true, permitted: true, dirty: true })).toContain('未保存')
    expect(reviewActionReason(db, task, 'reject', { available: true, permitted: false })).toContain('权限')
    db.settings.threshold = 99
    expect(reviewActionReason(db, task, 'approve')).toBeUndefined()
  })
  it('补评不覆盖已有失败结果，也不接受真实 Provider', () => {
    const { db, task, tick } = setup()
    tick()
    task.stages[0]!.quality = qualityGate.evaluate(db, 'SCRIPT', 20, 'video')
    evaluateMockReview(db, task, task.updatedAt, Date.now())
    expect(task.stages[0]!.quality.score).toBe(20)
    db.models.find(m => m.id === task.modelId)!.provider = 'ComfyUI'
    expect(() => evaluateMockReview(db, task, task.updatedAt, Date.now())).toThrow('Mock')
  })
  it.each(['SCRIPT', 'STORYBOARD'])('%s 不通过不得进入下游', key => {
    const { db, task, tick } = setup()
    db.qualityConfigs = [{ stageId: key, threshold: 97 }]
    tick()
    expect(task.status).toBe('FAILED')
    expect(task.stages[task.stageIndex]?.key).toBe(key)
    expect(task.stages.find(s => s.key === 'VIDEO')?.status).toBe('pending')
    if (key === 'SCRIPT') expect(task.shots).toEqual([])
  })
  it('边界相等通过，维度与综合分独立，阶段结果隔离且原文保留', () => {
    const { db, task, tick } = setup()
    db.qualityConfigs = [{ stageId: 'SCRIPT', threshold: 96 }, { stageId: 'STORYBOARD', threshold: 95 }]
    tick()
    const story = task.stages.find(s => s.key === 'SCRIPT')!, shots = task.stages.find(s => s.key === 'STORYBOARD')!
    expect(story.quality).toMatchObject({ score: 96, threshold: 96, passed: true })
    expect(shots.quality?.threshold).toBe(95)
    expect(new Set(story.quality?.criteria.map(c => c.score)).size).toBe(6)
    expect(story.output).toBe(task.script)
    expect(shots.input).toBe(task.script)
    expect(task.stages.find(s => s.key === 'VIDEO')?.input).toBe(JSON.stringify(task.shots))
    expect(story.quality).not.toBe(shots.quality)
  })
  it('编辑和重试使旧评分失效，旧数据缺少上游评分不能跳入视频', () => {
    const { db, task, tick } = setup()
    tick(); invalidateReview(task, Date.now())
    expect(task.stageIndex).toBe(0)
    expect(task.stages.every(s => !s.quality && s.score === undefined)).toBe(true)
    restartTask(task, Date.now())
    task.stageIndex = task.stages.findIndex(s => s.key === 'VIDEO')
    task.status = 'RUNNING'; task.updatedAt = new Date(0).toISOString()
    advanceTask(db, task, Date.now())
    expect(task.status).toBe('FAILED')
  })
  it('图文采用六维，综合分独立按配置门禁，禁用覆盖使用全局阈值', () => {
    const db = createSeed()
    db.qualityConfigs = [{ stageId: 'ARTICLE_REVIEW', threshold: 73 }]
    expect(qualityGate.evaluate(db, 'ARTICLE_REVIEW', 73, 'article')).toMatchObject({ passed: true, threshold: 73 })
    const fail = qualityGate.evaluate(db, 'ARTICLE_REVIEW', 72.9, 'article')
    expect(fail.passed).toBe(false); expect(fail.criteria).toHaveLength(6)
    expect(fail.criteria.some(c => c.passed)).toBe(true)
    db.qualityConfigs[0]!.enabled = false
    expect(qualityGate.evaluate(db, 'ARTICLE_REVIEW', 73, 'article').threshold).toBe(db.settings.threshold)
  })
})
