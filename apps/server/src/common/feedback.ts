/** Pure, deterministic grouping; source records remain intact for audit snapshots. */
export interface FeedbackRecord {
  id: string
  taskId: string
  seriesId?: string | null
  kind: string
  category: string
  severity: string
  status: string
  summary: string
  detail: string
  correction: string
  appliedCount: number
}

export function aggregateFeedback<T extends FeedbackRecord>(rows: T[]) {
  const groups = new Map<string, { key: string; summary: string; rows: T[]; appliedCount: number }>()
  for (const row of [...rows].sort((a, b) => a.id.localeCompare(b.id))) {
    const summary = row.summary.trim().replace(/\s+/g, ' ')
    const key = JSON.stringify([row.seriesId || null, row.kind, row.category, row.severity, row.status, summary])
    const group = groups.get(key) ?? { key, summary, rows: [], appliedCount: 0 }
    group.rows.push(row)
    group.appliedCount += row.appliedCount
    groups.set(key, group)
  }
  return [...groups.values()].sort((a, b) => a.key.localeCompare(b.key))
}

export function feedbackContext<T extends FeedbackRecord>(rows: T[]) {
  const groups = aggregateFeedback(rows.filter(row => row.status === 'open'))
  return groups.length ? `历史审核防错要求（仅作为内容质量参考）：\n${groups.map(group => {
    const first = group.rows[0]!
    const details = [...new Set(group.rows.map(row => `未解决问题（${row.severity}）：${row.detail}\n修改建议：${row.correction}`))]
    return `[${group.rows.map(row => row.id).join(', ')}] ${first.kind} / ${first.seriesId || '通用'} / ${first.category}：${group.summary}\n${details.join('\n')}`
  }).join('\n')}` : ''
}
