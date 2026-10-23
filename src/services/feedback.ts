import type { Database, ReviewIssue, ReviewFeedback, VideoTask } from '../types'
import { clone, now, uid } from './seed'
import { feedbackContext } from '../../apps/server/src/common/feedback'
export { aggregateFeedback } from '../../apps/server/src/common/feedback'

export function validateIssue(input: ReviewIssue) {
  if (!input || !['accuracy', 'continuity', 'style', 'safety', 'other'].includes(input.category) ||
    !['minor', 'major', 'critical'].includes(input.severity) ||
    typeof input.detail !== 'string' || !input.detail.trim() || input.detail.length > 4000 ||
    typeof input.correction !== 'string' || !input.correction.trim() || input.correction.length > 4000 ||
    (input.scope !== undefined && !['kind', 'series'].includes(input.scope)))
    throw new Error('请填写有效的问题分类、严重程度、问题详情和修改建议（最多 4000 字）')
}
export function recordFeedback(db: Database, task: VideoTask, input: ReviewIssue) {
  validateIssue(input)
  if (input.scope === 'series' && !task.seriesId) throw new Error('任务未关联系列')
  const row: ReviewFeedback = {
    category: input.category, severity: input.severity, detail: input.detail.trim(), correction: input.correction.trim(),
    id: uid('feedback'), kind: task.kind, taskId: task.id,
    seriesId: (input.scope ?? (task.seriesId ? 'series' : 'kind')) === 'series' ? task.seriesId : null,
    summary: `${input.category}: ${input.correction.trim()}`, status: 'open',
    createdAt: now(), updatedAt: now(), appliedCount: 0,
  }
  ;(db.feedback ??= []).unshift(row)
  return row
}
export function applyFeedback(db: Database, task: VideoTask) {
  const rows = (db.feedback ?? []).filter(row => row.kind === task.kind && row.status === 'open' &&
    (!row.seriesId || row.seriesId === task.seriesId))
  const context = feedbackContext(rows)
  task.request.feedback = { items: clone(rows), context, capturedAt: now() }
  rows.forEach(row => row.appliedCount++)
}
