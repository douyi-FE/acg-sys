import { afterEach, describe, expect, it, vi } from 'vitest'
import { AiService } from '../apps/server/src/ai/ai.service'
import { creationPrompt, LlmProvider } from '../apps/server/src/ai/llm.provider'
import { AiTransport } from '../apps/server/src/ai/transport'
import { aggregateQuality, dimensions, parseQuality } from '../apps/server/src/ai/quality'
import type { DatabaseService } from '../apps/server/src/database/database.service'
const result = (key = 'SCRIPT', score = 83) => ({
  score, criteria: dimensions[key]!.map((name, i) => ({ name, score: 70 + i * 4, reason: `${name}：具体材料依据` })),
  suggestions: ['补充场景约束'],
})
afterEach(() => vi.restoreAllMocks())
const reviewer = { id: 'u', permissions: ['tasks.update', 'executions.create'] }
function setup() {
  const task = { id: 't', userId: 'u', kind: 'video', status: 'SUCCESS', script: '已保存故事',
    shots: [{ description: '开场', start: 0, end: 5 }], request: {}, updatedAt: new Date(0),
    stages: [{ key: 'SCRIPT' }, { key: 'STORYBOARD', quality: { score: 91 } }] }
  const db = {
    aIService: { findUnique: vi.fn(async () => ({ id: 's', kind: 'OLLAMA' })) },
    task: { findUnique: vi.fn(async () => ({ ...task })), findUniqueOrThrow: vi.fn(async () => task), update: vi.fn(), updateMany: vi.fn() },
    qualityGate: { findUnique: vi.fn(async () => ({ enabled: true, threshold: 83, stage: { key: 'SCRIPT', name: '故事' } })) },
    aIModel: { findUnique: vi.fn(async () => ({ id: 'm', enabled: true, remoteId: 'llm', service: { enabled: true, kind: 'OPENAI' } })) },
    auditLog: { create: vi.fn() }, $queryRaw: vi.fn(),
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(db),
  }
  return { task, db, ai: new AiService(db as unknown as DatabaseService) }
}
describe('真实阶段评估', () => {
  it('用途实际改变提示词，分镜必须引用故事且限制输入', () => {
    const prompt = creationPrompt({ purpose: 'storyboard', prompt: '三个镜头', story: '小猫寻找回家的路', mode: 'json' })
    expect(prompt).toContain('小猫寻找回家的路')
    expect(prompt).toContain('{"shots"')
    expect(prompt).toContain('continuity')
    expect(prompt).toContain('cameraMovement')
    expect(prompt).toContain('shotSize')
    expect(prompt).toContain('safeArea')
    expect(creationPrompt({ purpose: 'script', prompt: '小猫回家' })).toContain('冲突发展')
    expect(creationPrompt({ purpose: 'prompt', prompt: '原文' })).toBe('原文')
    expect(() => creationPrompt({ purpose: 'storyboard', prompt: '镜头', story: ' ' })).toThrow('STORYBOARD_STORY_REQUIRED')
    expect(() => creationPrompt({ purpose: 'storyboard', prompt: '镜头', story: '字'.repeat(60001) })).toThrow()
    expect(() => creationPrompt({ purpose: 'script', prompt: '字'.repeat(100000) })).toThrow('INVALID_PROMPT')
  })
  it('缺故事在创建执行和访问服务之前拒绝', async () => {
    const { ai, db } = setup()
    const submit = vi.spyOn(ai, 'submit')
    await expect(ai.generate(reviewer, { serviceId: 's', modelId: 'm', purpose: 'storyboard', prompt: '分镜' })).rejects.toThrow('STORYBOARD_STORY_REQUIRED')
    expect(submit).not.toHaveBeenCalled()
    expect(db.aIService.findUnique).not.toHaveBeenCalled()
  })
  it('生成入口将用途构建后的提示词送入执行，普通与流式共用此入口', async () => {
    const { ai } = setup()
    const submit = vi.spyOn(ai, 'submit').mockRejectedValue(new Error('STOP_BEFORE_GENERATION'))
    await expect(ai.generate(reviewer, { serviceId: 's', modelId: 'm', purpose: 'storyboard', story: '故事原文', prompt: '三个镜头', mode: 'json' })).rejects.toThrow('STOP_BEFORE_GENERATION')
    expect(submit.mock.calls[0]?.[1].input).toMatchObject({ mode: 'json', prompt: expect.stringContaining('故事原文') })
    expect(submit.mock.calls[0]?.[1].input).toMatchObject({ prompt: expect.stringContaining('{"shots"') })
  })
  it('同一进程忙碌拒绝可重试，完成后释放限载', async () => {
    const { ai } = setup()
    let release!: (value: { text: string; result: ReturnType<typeof result> }) => void
    vi.spyOn(LlmProvider.prototype, 'generate').mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
      .mockResolvedValue({ text: '', result: result() })
    const first = ai.evaluateStage(reviewer, 't', { stageId: 's', modelId: 'm' })
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    await expect(ai.evaluateStage(reviewer, 't', { stageId: 's', modelId: 'm' })).rejects.toMatchObject({ code: 'QUALITY_BUSY' })
    release({ text: '', result: result() })
    await first
    await expect(ai.evaluateStage(reviewer, 't', { stageId: 's', modelId: 'm' })).resolves.toMatchObject({ passed: true })
  })
  it.each([{}, { capabilities: null }, { capabilities: 'completion' }])('旧版或非法能力元数据明确拒绝，不猜测能力 %j', async info => {
    const { ai, db } = setup()
    db.aIModel.findUnique.mockResolvedValueOnce({ id: 'm', enabled: true, remoteId: 'old', service: { enabled: true, kind: 'OLLAMA' } })
    vi.spyOn(AiTransport.prototype, 'request').mockResolvedValue(info)
    const generate = vi.spyOn(LlmProvider.prototype, 'generate')
    await expect(ai.evaluateStage(reviewer, 't', { stageId: 's', modelId: 'm' })).rejects.toThrow('OLLAMA_CAPABILITIES_UNCONFIRMED_UPGRADE_REQUIRED')
    expect(generate).not.toHaveBeenCalled()
  })
  it('独立评审串行聚合，拒绝重复模型、超量和无执行权限', async () => {
    const { ai } = setup()
    const generate = vi.spyOn(LlmProvider.prototype, 'generate')
      .mockResolvedValueOnce({ text: '', result: result('SCRIPT', 70) })
      .mockResolvedValueOnce({ text: '', result: result('SCRIPT', 90) })
    const quality = await ai.evaluateStage(reviewer, 't', { stageId: 's', modelIds: ['a', 'b'] })
    expect(quality).toMatchObject({ score: 80, passed: false, threshold: 83, aggregation: 'arithmetic-mean' })
    expect(generate).toHaveBeenCalledTimes(2)
    for (const modelIds of [[], ['a', 'a'], ['a', 'b', 'c', 'd']])
      await expect(ai.evaluateStage(reviewer, 't', { stageId: 's', modelIds })).rejects.toThrow()
    await expect(ai.evaluateStage({ id: 'u', permissions: ['tasks.update'] }, 't', { stageId: 's', modelId: 'a' })).rejects.toThrow('FORBIDDEN')
  })
  it('Ollama embedding 模型拒绝文字评审，不触发生成', async () => {
    const { ai, db } = setup()
    db.aIModel.findUnique.mockResolvedValueOnce({ id: 'm', enabled: true, remoteId: 'embed', service: { enabled: true, kind: 'OLLAMA' } })
    const request = vi.spyOn(AiTransport.prototype, 'request').mockResolvedValue({ capabilities: ['embedding'] })
    const generate = vi.spyOn(LlmProvider.prototype, 'generate')
    await expect(ai.evaluateStage(reviewer, 't', { stageId: 's', modelId: 'm' })).rejects.toThrow('TEXT_COMPLETION_CAPABILITY_REQUIRED')
    expect(request).toHaveBeenCalledWith(expect.anything(), '/api/show', expect.objectContaining({ body: { model: 'embed' } }))
    expect(generate).not.toHaveBeenCalled()
  })
  it('多模型按总分及各维度独立求平均，拒绝空评审', () => {
    const names = dimensions.SCRIPT!
    const reviews = [70, 90].map((score, i) => ({ ...parseQuality(result('SCRIPT', score), 83, names), modelId: `m${i}` }))
    const quality = aggregateQuality(reviews, 83, names)
    expect(quality.score).toBe(80)
    expect(quality.passed).toBe(false)
    expect(quality.criteria[0]?.score).toBe(70)
    expect(quality.reviews).toHaveLength(2)
    expect(() => aggregateQuality([], 83, names)).toThrow()
  })
  it.each(['SCRIPT', 'STORYBOARD', 'ARTICLE_REVIEW'])('%s 独立维度与综合分及阈值边界', key => {
    expect(parseQuality(result(key), 83, dimensions[key]!)).toMatchObject({ passed: true, source: 'AI', score: 83 })
    expect(parseQuality(result(key), 83.1, dimensions[key]!).passed).toBe(false)
    expect(new Set(parseQuality(result(key), 83, dimensions[key]!).criteria.map(c => c.score)).size).toBe(6)
    expect(() => parseQuality({ ...result(key), criteria: [] }, 83, dimensions[key]!)).toThrow()
    expect(() => parseQuality({ ...result(key), score: 101 }, 83, dimensions[key]!)).toThrow()
  })
  it('服务端读取材料和配置，保存单阶段评分，不覆盖其它阶段', async () => {
    const { db, ai } = setup()
    const generate = vi.spyOn(LlmProvider.prototype, 'generate').mockResolvedValue({ text: '', result: result() })
    const quality = await ai.evaluateStage(reviewer, 't', { stageId: 'stage', modelId: 'm', threshold: 1 })
    expect(quality.threshold).toBe(83)
    expect(generate.mock.calls[0]?.[2]).toMatchObject({ mode: 'json' })
    expect(JSON.stringify(generate.mock.calls[0]?.[2])).toContain('已保存故事')
    const stages = db.task.update.mock.calls[0] as unknown
    expect(JSON.stringify(stages)).toContain('"score":91')
    expect(JSON.stringify(stages)).toContain('"source":"AI"')
  })
  it('真实网络错误或非法评分不会回退 Mock，不持久化伪造结果', async () => {
    const { db, ai } = setup()
    const generate = vi.spyOn(LlmProvider.prototype, 'generate').mockRejectedValue(new Error('真实服务失败'))
    await expect(ai.evaluateStage(reviewer, 't', { stageId: 's', modelId: 'm' })).rejects.toThrow('真实服务失败')
    generate.mockResolvedValue({ text: '', result: { score: 99 } })
    await expect(ai.evaluateStage(reviewer, 't', { stageId: 's', modelId: 'm' })).rejects.toThrow()
    expect(db.task.update).not.toHaveBeenCalled()
    expect(db.task.updateMany).toHaveBeenCalledTimes(2)
  })
  it('编辑材料清除旧评分；运行或结果未知的任务不可修改', async () => {
    const { db, ai, task } = setup()
    await ai.saveQualityContent({ id: 'u' }, 't', { script: '修改后的故事', shots: [] })
    const saved = JSON.stringify(db.task.update.mock.calls[0])
    expect(saved).toContain('修改后的故事')
    expect(saved).not.toContain('"score":91')
    expect(saved).toContain('"approved":false')
    task.status = 'UNKNOWN_OUTCOME'
    await expect(ai.saveQualityContent({ id: 'u' }, 't', { script: '再次修改', shots: [] })).rejects.toThrow('TASK_ALREADY_ACTIVE')
    expect(db.task.update).toHaveBeenCalledTimes(1)
  })
  it('未配置、越权、评估期间内容变化均拒绝', async () => {
    const { db, ai, task } = setup()
    const generate = vi.spyOn(LlmProvider.prototype, 'generate')
    await expect(ai.evaluateStage({ id: 'other' }, 't', { stageId: 's', modelId: 'm' })).rejects.toThrow()
    db.qualityGate.findUnique.mockResolvedValueOnce({ enabled: false, threshold: 83, stage: { key: 'SCRIPT', name: '故事' } })
    await expect(ai.evaluateStage(reviewer, 't', { stageId: 's', modelId: 'm' })).rejects.toThrow('QUALITY_GATE_NOT_CONFIGURED')
    expect(generate).not.toHaveBeenCalled()
    generate.mockImplementation(async () => {
      task.updatedAt = new Date(1)
      return { text: '', result: result() }
    })
    await expect(ai.evaluateStage(reviewer, 't', { stageId: 's', modelId: 'm' })).rejects.toThrow('CONTENT_CHANGED')
    expect(db.task.update).not.toHaveBeenCalled()
  })
})
