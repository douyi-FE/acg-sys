import { test, expect } from '@playwright/test'
import { createDemoSeed, createTask } from '../../src/services/seed'
test.use({ channel: process.env.PLAYWRIGHT_CHANNEL })

test('create a shared series, validate inline, create custom sports article and filter persisted task', async ({ page }) => {
  await page.goto('/hot-topics')
  await page.getByRole('button', { name: '新建系列', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: /确|OK/ }).click()
  await expect(dialog.locator('.inline-field-invalid')).toHaveCount(3)
  await dialog.getByLabel('系列名称').fill('体育战术')
  await dialog.getByLabel('主题背景').fill('篮球团队防守')
  await dialog.getByLabel('统一风格').fill('专业克制')
  await dialog.getByLabel('封面图片 URL（可选）', { exact: true }).fill('javascript:alert(1)')
  await dialog.getByRole('button', { name: /确|OK/ }).click()
  await expect(dialog.getByLabel('封面图片 URL（可选）')).toHaveAttribute('aria-invalid', 'true')
  await expect(dialog.locator('.inline-field-error')).toContainText(['HTTP(S)'])
  await dialog.getByLabel('封面图片 URL（可选）').fill('https://images.example/cover.png')
  await dialog.getByLabel('头像图片 URL（可选）', { exact: true }).fill('https://images.example/avatar.png')
  await dialog.getByRole('button', { name: /确|OK/ }).click()
  await expect(dialog).not.toBeVisible()
  await expect(page.locator('.series-card').filter({ hasText: '体育战术' })).toBeVisible()
  await page.goto('/series')
  await page.getByRole('button', { name: '编辑', exact: true }).click()
  await expect(dialog.getByLabel('封面图片 URL（可选）', { exact: true })).toHaveValue('https://images.example/cover.png')
  await expect(dialog.getByLabel('头像图片 URL（可选）', { exact: true })).toHaveValue('https://images.example/avatar.png')
  await dialog.getByLabel('封面图片 URL（可选）', { exact: true }).fill('')
  await dialog.getByLabel('头像图片 URL（可选）', { exact: true }).fill('')
  await dialog.getByRole('button', { name: /确|OK/ }).click()
  await expect(dialog).not.toBeVisible()
  await page.reload()
  await page.getByRole('button', { name: '编辑', exact: true }).click()
  await expect(dialog.getByLabel('封面图片 URL（可选）', { exact: true })).toHaveValue('')
  await expect(dialog.getByLabel('头像图片 URL（可选）', { exact: true })).toHaveValue('')
  await dialog.getByRole('button', { name: /取\s*消|Cancel/ }).click()
  await page.goto('/hot-topics?create=article')
  await page.locator('.series-picker .ant-select').click()
  await page.locator('.ant-select-item-option-content').filter({ hasText: '体育战术' }).click()
  await page.getByLabel('文章主题').fill('区域联防的优势')
  await page.getByRole('button', { name: '创建主题文章', exact: true }).click()
  await expect(page).toHaveURL(/\/articles\/article-/)
  const seriesId = await page.evaluate(() => {
    const db = JSON.parse(localStorage.getItem('acg-content-factory-db')!)
    return db.series.find((row: { name: string }) => row.name === '体育战术').id as string
  })
  await page.goto(`/tasks?series=${encodeURIComponent(seriesId)}`)
  await expect(page.locator('.task-title')).toHaveText('区域联防的优势')
  await page.reload()
  await expect(page.locator('.task-title')).toHaveText('区域联防的优势')
  await page.locator('.task-title').click()
  await expect(page.getByText('内容系列：体育战术', { exact: true })).toBeVisible()
  await expect(page.locator('pre').filter({ hasText: '统一风格：专业克制' }).first()).toBeVisible()
})

function factoryFixture() {
  const db = createDemoSeed()
  const time = new Date().toISOString()
  db.series = [
    { id: 'sports', name: '体育系列', description: '体育', style: '专业', createdAt: time, updatedAt: time },
    { id: 'empty', name: '空系列', description: '空', style: '简洁', createdAt: time, updatedAt: time },
  ]
  const base = db.tasks[0]!
  db.tasks = [
    { ...createTask({ ...base.request, title: '体育视频', seriesId: 'sports' }), id: 'video-sports', status: 'CANCELLED' },
    { ...createTask({ ...base.request, title: '独立视频', seriesId: undefined }), id: 'video-none', status: 'CANCELLED' },
    { ...createTask({ ...base.request, title: '体育文章任务', seriesId: 'sports' }, 'article'), id: 'article-sports', status: 'CANCELLED' },
    { ...createTask({ ...base.request, title: '独立文章任务', seriesId: undefined }, 'article'), id: 'article-none', status: 'CANCELLED' },
  ]
  db.articles = [{
    id: 'draft-sports', taskId: 'article-sports', topicId: '', title: '体育文章草稿',
    outline: '', body: '文章正文', platform: '自定义', status: 'draft', updatedAt: time, safety: [],
  }]
  return db
}

test('shared image cards load, fall back and fit desktop and mobile', async ({ page }) => {
  const db = factoryFixture()
  Object.assign(db.series![0]!, {
    coverUrl: 'https://images.example/cover.svg', avatarUrl: 'https://images.example/avatar.svg',
    description: '篮球团队防守与战术解读。'.repeat(40),
  })
  Object.assign(db.series![1]!, { coverUrl: 'https://images.example/missing.png', avatarUrl: 'https://images.example/missing-avatar.png' })
  await page.route('https://images.example/**', route => route.request().url().endsWith('.svg')
    ? route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="70"><rect width="160" height="70" fill="#635bdb"/></svg>' })
    : route.fulfill({ status: 404, body: '' }))
  await page.addInitScript(value => localStorage.setItem('acg-content-factory-db', value), JSON.stringify(db))
  for (const path of ['/video', '/hot-topics']) {
    await page.goto(`${path}?devMode=demo`)
    const sports = page.locator('.series-card').filter({ hasText: '体育系列' })
    const empty = page.locator('.series-card').filter({ hasText: '空系列' })
    await expect(sports.locator('img')).toHaveCount(2)
    await expect.poll(() => sports.locator('img').evaluateAll(images => images.every(image => (image as HTMLImageElement).naturalWidth > 0))).toBe(true)
    await expect(empty.locator('img')).toHaveCount(0)
    await expect(empty.locator('.cover-fallback')).toBeVisible()
    await expect(empty.locator('.series-avatar')).toHaveText('空')
    await expect(page.locator('.series-card').filter({ hasText: '未关联系列' }).locator('.series-description')).toContainText('独立项目')
    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: 1000 })
      const card = (await sports.boundingBox())!
      const cover = (await sports.locator('.series-cover').boundingBox())!
      const title = (await sports.locator('strong').boundingBox())!
      const description = (await sports.locator('.series-description').boundingBox())!
      const footer = (await sports.locator('.series-action-bar').boundingBox())!
      expect(cover.width / cover.height).toBeCloseTo(16 / 7, 1)
      expect(title.y).toBeGreaterThan(cover.y + cover.height)
      expect(description.y).toBeGreaterThanOrEqual(title.y + title.height)
      expect(footer.y).toBeGreaterThanOrEqual(description.y + description.height)
      expect(footer.y + footer.height).toBeLessThanOrEqual(card.y + card.height)
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    }
  }
})

test('factory cards filter projects, count drafts once, navigate back and show unassigned and empty series', async ({ page }) => {
  await page.addInitScript(value => localStorage.setItem('acg-content-factory-db', value), JSON.stringify(factoryFixture()))
  await page.goto('/video?devMode=demo')
  await expect(page.locator('.series-card button a, .series-card button button, .series-card a button')).toHaveCount(0)
  const sports = page.locator('.series-card').filter({ hasText: '体育系列' })
  await expect(sports.locator('.series-action-count')).toHaveAttribute('aria-label', '1 个视频项目')
  await expect(page.locator('.task-row')).toHaveCount(0)
  await sports.getByRole('link', { name: /查看视频列表/ }).click()
  await expect(page.locator('.task-title')).toHaveText('体育视频')
  await page.getByLabel('搜索任务', { exact: true }).fill('不存在')
  await expect(page.locator('.task-row')).toHaveCount(0)
  await page.getByRole('button', { name: '返回系列' }).click()
  await page.locator('.series-card').filter({ hasText: '未关联系列' }).getByRole('link', { name: /查看视频列表/ }).click()
  await expect(page.locator('.task-title')).toHaveText('独立视频')
  await page.reload()
  await expect(page.locator('.task-title')).toHaveText('独立视频')
  await page.getByRole('button', { name: '返回系列' }).click()
  await page.locator('.series-card').filter({ hasText: '空系列' }).getByRole('link', { name: /查看视频列表/ }).click()
  await expect(page.getByText('没有匹配的任务，请调整筛选条件或创建新任务。')).toBeVisible()
  await page.goto('/hot-topics')
  await expect(page.getByRole('heading', { name: '热点发现与选题' })).toHaveCount(0)
  await expect(page.getByLabel('文章主题', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '自定义文章', exact: true })).toHaveCount(0)
  await expect(page.getByRole('link', { name: '发现热点', exact: true })).toHaveCount(0)
  await page.goto('/hot-topics?view=hotspots')
  await expect(page.getByRole('heading', { name: '热点发现与选题' })).toBeVisible()
  await page.goto('/hot-topics')
  const sportsArticleCard = page.locator('.series-card').filter({ hasText: '体育系列' })
  await expect(sportsArticleCard.locator('.series-action-count')).toHaveAttribute('aria-label', '1 个文章项目')
  await sportsArticleCard.getByRole('link', { name: /查看文章列表/ }).click()
  await expect(page.locator('.article-grid h2')).toHaveText('体育文章草稿')
  await page.getByLabel('搜索文章项目').fill('不存在')
  await expect(page.locator('.article-grid')).toHaveCount(0)
  await page.getByRole('button', { name: '返回系列' }).click()
  await page.locator('.series-card').filter({ hasText: '未关联系列' }).getByRole('link', { name: /查看文章列表/ }).click()
  await expect(page.locator('.article-grid h2')).toHaveText('独立文章任务')
  await page.goBack()
  await expect(page.locator('.series-card').filter({ hasText: '体育系列' })).toBeVisible()
  await page.goto('/articles?series=sports')
  await expect(page.locator('.article-grid h2')).toHaveText('体育文章草稿')
})

test('custom subject has separated label, control and inline error on desktop and mobile', async ({ page }) => {
  await page.goto('/hot-topics?create=article&devMode=demo')
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 900 })
    const label = page.locator('label[for="custom-article-subject"]')
    const input = page.getByLabel('文章主题', { exact: true })
    const labelBox = (await label.boundingBox())!
    const inputBox = (await input.boundingBox())!
    expect(inputBox.y - labelBox.y - labelBox.height).toBeGreaterThanOrEqual(8)
    expect(inputBox.width).toBeGreaterThan(200)
    await page.getByRole('button', { name: '创建主题文章', exact: true }).click()
    await expect(input).toHaveAttribute('aria-invalid', 'true')
    const error = page.locator('.subject-field .inline-field-error')
    await expect(error).toHaveText('请填写文章主题')
    const errorBox = (await error.boundingBox())!
    const invalidBox = (await input.boundingBox())!
    expect(errorBox.y).toBeGreaterThanOrEqual(invalidBox.y + invalidBox.height)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
  }
})

test('real factory groups server tasks without mock claims or draft dependency', async ({ page }) => {
  const db = factoryFixture()
  db.articles = []
  await page.route('**/api/auth/refresh', route => route.fulfill({ json: { data: { accessToken: 'test-token' } } }))
  await page.route('**/api/auth/me', route => route.fulfill({ json: { data: {
    id: 'reader', username: 'reader', permissions: ['workspace.read', 'tasks.read'],
  } } }))
  await page.route('**/api/workspace', route => route.fulfill({ json: { data: db } }))
  await page.goto('/video?devMode=real')
  await expect(page.getByText('Mock 演示环境：', { exact: false })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '创建视频任务' })).toHaveCount(0)
  await page.locator('.series-card').filter({ hasText: '体育系列' }).getByRole('link', { name: /查看视频列表/ }).click()
  await expect(page.locator('.task-title')).toHaveText('体育视频')
  await page.goto('/hot-topics?devMode=real')
  await page.locator('.series-card').filter({ hasText: '体育系列' }).getByRole('link', { name: /查看文章列表/ }).click()
  await expect(page.locator('.article-grid h2')).toHaveText('体育文章任务')
  await expect(page.getByRole('link', { name: '前往真实内容创作' })).toHaveCount(0)
  await expect(page.getByLabel('文章主题', { exact: true })).toHaveCount(0)
})

for (const path of ['/video', '/hot-topics']) {
  test(`create series directly in ${path} with shared inline validation`, async ({ page }) => {
    await page.goto(`${path}?devMode=demo`)
    await page.locator('.series-create').getByRole('button', { name: '新建系列' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: /确|OK/ }).click()
    await expect(dialog.locator('.inline-field-invalid')).toHaveCount(3)
    await dialog.getByLabel('系列名称').fill('工厂新系列')
    await dialog.getByLabel('主题背景').fill('团队协作')
    await dialog.getByLabel('统一风格').fill('专业')
    await dialog.getByLabel('封面图片 URL（可选）', { exact: true }).fill('javascript:bad')
    await dialog.getByRole('button', { name: /确|OK/ }).click()
    await expect(dialog.locator('.inline-field-invalid')).toHaveCount(1)
    await dialog.getByLabel('封面图片 URL（可选）').fill('')
    await dialog.getByRole('button', { name: /确|OK/ }).click()
    await expect(dialog).not.toBeVisible()
    await expect(page.locator('.series-card').filter({ hasText: '工厂新系列' })).toBeVisible()
    await page.reload()
    await expect(page.locator('.series-card').filter({ hasText: '工厂新系列' })).toBeVisible()
  })
}

test('card creation presets video and article, keeps browsing separate and clears unassigned', async ({ page }) => {
  await page.addInitScript(value => localStorage.setItem('acg-content-factory-db', value), JSON.stringify(factoryFixture()))
  await page.goto('/video?devMode=demo')
  await expect(page.getByRole('button', { name: '创建视频任务', exact: true })).toHaveCount(0)
  const createVideo = page.locator('.series-card').filter({ hasText: '体育系列' }).getByRole('link', { name: '创建视频', exact: true })
  await createVideo.focus()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/video\/new\?kind=video&seriesId=sports/)
  await expect(page.locator('.series-picker .ant-select-selection-item')).toHaveText('体育系列')
  await page.reload()
  await expect(page.locator('.series-picker .ant-select-selection-item')).toHaveText('体育系列')
  await page.goBack()
  await expect(page.locator('.series-card').filter({ hasText: '体育系列' })).toBeVisible()
  await page.locator('.series-card').filter({ hasText: '未关联系列' }).getByRole('link', { name: '创建视频', exact: true }).click()
  await expect(page.locator('.series-picker .ant-select-selection-placeholder')).toHaveText('不加入系列')
  await page.goto('/hot-topics')
  await expect(page.getByRole('button', { name: '自定义文章', exact: true })).toHaveCount(0)
  await expect(page.getByRole('link', { name: '发现热点', exact: true })).toHaveCount(0)
  await page.locator('.series-card').filter({ hasText: '体育系列' }).getByRole('link', { name: '创建文章', exact: true }).click()
  await expect(page).toHaveURL(/create=article&seriesId=sports#custom-article/)
  await expect(page.getByLabel('文章主题', { exact: true })).toBeFocused()
  await expect(page.locator('.custom-article .ant-select-selection-item')).toHaveText('体育系列')
  await expect(page.locator('.series-card')).toHaveCount(0)
  await page.reload()
  await expect(page.getByLabel('文章主题', { exact: true })).toBeFocused()
  await page.getByLabel('文章主题', { exact: true }).fill('预选系列文章')
  await page.getByRole('button', { name: '创建主题文章', exact: true }).click()
  await expect(page).toHaveURL(/\/articles\/article-/)
  const series = await page.evaluate(() => {
    const db = JSON.parse(localStorage.getItem('acg-content-factory-db')!)
    return db.tasks.find((task: { title: string }) => task.title === '预选系列文章')?.seriesId
  })
  expect(series).toBe('sports')
  await page.goto('/hot-topics?devMode=demo')
  await page.locator('.series-card').filter({ hasText: '未关联系列' }).getByRole('link', { name: '创建文章', exact: true }).click()
  await expect(page.locator('.custom-article .ant-select-selection-placeholder')).toHaveText('不加入系列')
  await expect(page.getByLabel('文章主题', { exact: true })).toBeFocused()
  await page.goBack()
  await expect(page.locator('.custom-article')).toHaveCount(0)
  await expect(page.locator('.series-card').filter({ hasText: '体育系列' })).toBeVisible()
  await page.goto('/articles')
  await expect(page.locator('.series-create-footer, .series-create')).toHaveCount(0)
})

for (const canCreate of [true, false]) {
  test(`real factory creation controls and presets with tasks.create=${canCreate}`, async ({ page }) => {
    const db = factoryFixture()
    await page.route('**/api/auth/refresh', route => route.fulfill({ json: { data: { accessToken: 'test-token' } } }))
    await page.route('**/api/auth/me', route => route.fulfill({ json: { data: {
      id: 'user', username: 'user', permissions: ['workspace.read', 'tasks.read', ...(canCreate ? ['tasks.create'] : [])],
    } } }))
    await page.route('**/api/workspace', route => route.fulfill({ json: { data: db } }))
    await page.route('**/api/series', async route => {
      const input = route.request().postDataJSON()
      const row = { ...input, id: `created-${db.series!.length}`, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
      db.series!.push(row)
      await route.fulfill({ json: { data: row } })
    })
    for (const endpoint of ['providers', 'llm/models', 'workflows']) {
      await page.route(`**/api/${endpoint}`, route => route.fulfill({ json: { data: [] } }))
    }
    for (const [path, action, kind] of [['/video', '创建视频', 'video'], ['/hot-topics', '创建文章', 'article']]) {
      await page.goto(`${path}?devMode=real`)
      if (!canCreate) {
        await expect(page.getByRole('button', { name: /新建系列|创建/ })).toHaveCount(0)
        await expect(page.locator('.series-create-footer')).toHaveCount(0)
        continue
      }
      await page.locator('.series-create').getByRole('button', { name: '新建系列' }).click()
      const dialog = page.getByRole('dialog')
      await dialog.getByLabel('系列名称').fill(`真实${kind}系列`)
      await dialog.getByLabel('主题背景').fill('服务端保存')
      await dialog.getByLabel('统一风格').fill('简洁')
      await dialog.getByRole('button', { name: /确|OK/ }).click()
      await expect(dialog).not.toBeVisible()
      await expect(page.locator('.series-card').filter({ hasText: `真实${kind}系列` })).toBeVisible()
      await page.locator('.series-card').filter({ hasText: '体育系列' }).getByRole('link', { name: action, exact: true }).click()
      await expect(page).toHaveURL(new RegExp(`/video/new\\?kind=${kind}&seriesId=sports`))
      await expect(page.locator('.series-picker .ant-select-selection-item')).toHaveText('体育系列')
      if (kind === 'article') await expect(page.getByText('真实文章生成保存为任务与文本资产', { exact: false })).toBeVisible()
      await page.reload()
      await expect(page.locator('.series-picker .ant-select-selection-item')).toHaveText('体育系列')
      await page.goBack()
      await page.locator('.series-card').filter({ hasText: '未关联系列' }).getByRole('link', { name: action, exact: true }).click()
      await expect(page.locator('.series-picker .ant-select-selection-placeholder')).toHaveText('不加入系列')
    }
  })
}
