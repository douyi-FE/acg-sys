import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const source = readFileSync(new URL('../../src/pages/tasks/TaskDetail.vue', import.meta.url), 'utf8')
const template = source.slice(source.indexOf('<template>'), source.lastIndexOf('</template>') + '</template>'.length)
const styles = source.slice(source.indexOf('<style scoped>'), source.lastIndexOf('</style>'))
const preview = readFileSync(new URL('../../src/components/TaskReviewPreview.vue', import.meta.url), 'utf8')
const assets = readFileSync(new URL('../../src/components/TaskAssetsPanel.vue', import.meta.url), 'utf8')
const cards = readFileSync(new URL('../../src/pages/tasks/TaskCards.vue', import.meta.url), 'utf8')
const feedback = readFileSync(new URL('../../src/components/ReviewFeedbackPanel.vue', import.meta.url), 'utf8')

describe('TaskDetail production pipeline layout', () => {
  it('gives review and sibling module shells the same full-width box and responsive padding', () => {
    expect(template.match(/<ReviewFeedbackPanel\b[^>]*>/)?.[0]).toContain('class="task-detail-panel"')
    const shell = styles.match(/\.detail > \.panel,\s*\.detail > \.task-detail-panel,\s*\.detail > \.ant-collapse\s*\{([^}]+)\}/)?.[1]
    expect(shell).toBeDefined()
    for (const rule of ['box-sizing: border-box', 'width: 100%', 'min-width: 0', 'max-width: none', 'margin: 0']) {
      expect(shell).toContain(rule)
    }
    expect(styles).toMatch(/\.detail\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\)/)
    expect(styles).toMatch(/\.detail > \.panel,\s*\.detail > \.task-detail-panel\s*\{\s*padding: 24px;/)
    expect(styles).toMatch(/@media \(max-width: 760px\)\s*\{\s*\.detail > \.panel,\s*\.detail > \.task-detail-panel\s*\{\s*padding: 16px;/)
  })

  it('keeps the feedback width cap and spacing for task-list dialogs', () => {
    expect(cards.match(/<ReviewFeedbackPanel\b[^>]*>/)?.[0]).not.toContain('task-detail-panel')
    expect(feedback).toMatch(/\.feedback-panel\s*\{[^}]*max-width: 1040px;/)
    expect(feedback).toMatch(/\.feedback-panel\s*\{[^}]*margin: 24px auto;/)
    expect(cards).toContain('width="min(1100px, 96vw)"')
  })

  it('keeps preview, production pipeline, and manual review in order', () => {
    expect(template).not.toContain('<a-collapse-panel key="production"')
    expect(template.indexOf('<TaskReviewPreview')).toBeLessThan(template.indexOf('data-testid="production-pipeline"'))
    expect(template.indexOf('data-testid="production-pipeline"')).toBeLessThan(template.indexOf('<ReviewFeedbackPanel'))
    expect(template.match(/<ReviewFeedbackPanel/g)).toHaveLength(1)
    expect(template.match(/<TaskReviewPreview/g)).toHaveLength(1)
    expect(template.match(/<TaskAssetsPanel/g)).toHaveLength(1)
    expect(template.indexOf('<ReviewFeedbackPanel')).toBeLessThan(template.indexOf('<TaskAssetsPanel'))
    expect(template.indexOf('<TaskAssetsPanel')).toBeLessThan(template.indexOf('key="content-output"'))
    expect(template.indexOf('data-testid="production-pipeline"')).toBeLessThan(template.indexOf('id="stage-inspector"'))
    expect(template.indexOf('id="stage-inspector"')).toBeLessThan(template.indexOf('<ReviewFeedbackPanel'))
    expect(template.indexOf('id="stage-inspector"')).toBeLessThan(template.indexOf('key="content-output"'))
    expect(template.indexOf('<TaskAssetsPanel')).toBeLessThan(template.indexOf('key="content-output"'))
    expect(preview).not.toContain('ReviewFeedbackPanel')
    expect(preview).not.toContain('TaskAssetsPanel')
    expect(assets).not.toContain('ReviewFeedbackPanel')
    expect(template).toContain('阶段执行详情 · {{ stage?.name || \'请选择生产节点\' }}')
    expect(template).not.toContain('<h2>{{ stage.name }}</h2>')
  })

  it('names production control and final manual review by their responsibilities', () => {
    expect(template).toContain('<h3 id="actions-heading">生产控制</h3>')
    expect(template).toContain('用于暂停、继续、重试、等待、取消任务，或更换模型重新执行。')
    expect(template).toContain('variant="final"')
    expect(feedback).toContain('aria-label="最终人工审核"')
    expect(feedback).toContain('<h3>最终人工审核</h3>')
    expect(feedback).toContain('决定本任务是否进入可交付状态')
    expect(feedback).not.toContain('补评旧 Mock 文字材料')
    expect(feedback).toContain('历史防错记录仅作为辅助信息')
  })

  it('shows status guidance for production and review readiness', () => {
    expect(template).toContain('data-testid="task-status-guidance"')
    expect(source).toContain('等待生产开始')
    expect(source).toContain('当前可进入最终人工审核')
    expect(source).toContain('进入可交付状态')
    expect(feedback).toContain('等待生产完成，暂不可进行最终人工审核')
    expect(feedback).toContain('生产已完成，可审核')
    expect(feedback).toContain('final-review-panel.review-approved')
    expect(cards.match(/<ReviewFeedbackPanel\b[^>]*>/)?.[0]).not.toContain('variant="final"')
  })

  it('keeps task-list approval separate and delegates downloads to the assets panel', () => {
    expect(cards.match(/<ReviewFeedbackPanel/g)).toHaveLength(1)
    expect(cards).toContain('v-if="!showDelivery"')
    expect(cards).toContain('<TaskAssetsPanel')
    expect(cards).toContain('delivery-only')
    expect(cards).not.toContain(": 'delivery' : 'full'")
  })

  it('renders stage cards as an arrow-connected flow with operational metadata', () => {
    expect(template).toContain('class="stage-rail"')
    expect(template).toContain('class="stage-arrow"')
    expect(template).toContain('耗时 {{ item.duration ?? 0 }}s')
    expect(template).toContain('{{ item.score ?? \'暂无评分\' }}')
    expect(template).not.toContain('class="stage-index"')
    expect(template).toContain('class="stage-step"')
    expect(styles).toContain('flex-wrap: wrap')
    expect(styles).toContain('overflow: hidden')
    expect(styles).not.toMatch(/\.stage-rail[\s\S]*?overflow-x:\s*auto/)
    expect(styles).toContain('width: 220px')
  })

  it('keeps creative content and execution output in an independent area', () => {
    const contentOutput = template.slice(template.indexOf('key="content-output"'), template.indexOf('key="editor"'))
    expect(contentOutput).toContain('header="创作内容与执行输出"')
    expect(contentOutput).toContain('故事脚本与评分')
    expect(contentOutput).toContain('角色')
    expect(contentOutput).toContain('分镜与评分')
    expect(contentOutput).toContain('执行输出')
    expect(contentOutput).not.toContain('data-testid="task-review-preview"')
  })
})
