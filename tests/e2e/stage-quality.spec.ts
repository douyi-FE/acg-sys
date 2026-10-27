import { expect, test } from '@playwright/test'
import { createSeed, createTask } from '../../src/services/seed'
import { advanceTask } from '../../src/services/pipeline'
test.use({ channel: 'chrome' })

test('故事和分镜独立雷达图及文本，刷新持久化和移动端展示', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const db = createSeed()
  const task = createTask({ title: '阶段雷达验证', theme: '故事', type: '短剧', ratio: '1:1', duration: 30, platform: '本地', style: '写实', characters: '', modelId: 'minimax-h3', workflowId: 'minimax-video-v1', scenario: 'normal' })
  db.tasks = [task]
  db.qualityConfigs = [{ stageId: 'SCRIPT', threshold: 93 }, { stageId: 'STORYBOARD', threshold: 94 }]
  let time = Date.parse(task.updatedAt)
  for (let i = 0; i < 11; i++) advanceTask(db, task, time += db.settings.stageDuration)
  expect(task.status).toBe('REVIEWING')
  await page.addInitScript(value => {
    if (!localStorage.getItem('acg-content-factory-db')) localStorage.setItem('acg-content-factory-db', value)
  }, JSON.stringify(db))
  await page.goto(`/tasks/${task.id}?devMode=demo`)
  await expect(page.getByRole('img', { name: /故事脚本评分，维度范围/ })).toBeVisible()
  await page.getByRole('tab', { name: '分镜与评分' }).click()
  await expect(page.getByRole('img', { name: /分镜评分，维度范围/ })).toBeVisible()
  const cards = page.locator('.quality-radar')
  await expect(cards).toHaveCount(2)
  await expect(cards.first()).toContainText('配置阈值 93')
  await expect(cards.last()).toContainText('配置阈值 94')
  await expect(cards.first()).toContainText('剧情结构')
  await expect(cards.last()).toContainText('故事覆盖')
  await page.getByText('阶段评估与质量建议', { exact: true }).click()
  await expect(page.getByText('视频无 AI 综合分或分数门槛', { exact: false })).toBeVisible()
  expect(task.quality).toBeNull()
  expect(task.stages.find(s => s.key === 'QA')?.score).toBeUndefined()
  await page.getByRole('tab', { name: '故事脚本与评分' }).click()
  await cards.first().getByText('维度分数与评估理由', { exact: true }).click()
  await expect(cards.first()).toContainText('Mock 独立维度样例')
  await expect(cards.first().locator('svg polygon[fill-opacity]')).toHaveCount(1)
  await page.reload()
  await expect(cards.first()).toContainText('综合分 96')
  await page.setViewportSize({ width: 390, height: 844 })
  await cards.first().scrollIntoViewIfNeeded()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('acg-content-factory-db')!)
    delete saved.tasks[0].stages[0].quality
    localStorage.setItem('acg-content-factory-db', JSON.stringify(saved))
  })
  await page.reload()
  await expect(cards.first()).toContainText('尚未评估')
  await expect(cards.first().locator('svg[aria-label]')).toHaveCount(0)
  await page.getByRole('tab', { name: '分镜与评分' }).click()
  await expect(cards.last().locator('svg[aria-label]')).toHaveCount(1)
  expect(errors).toEqual([])
})
