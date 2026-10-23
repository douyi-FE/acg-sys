import type { ContentSeries, Database, VideoRequest } from '../types'

export function seriesContext(series: Pick<ContentSeries, 'name' | 'description' | 'style'>): string {
  return `系列：${series.name}\n主题背景：${series.description}\n统一风格：${series.style}`
}

export function imageUrlError(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return
  if (typeof value === 'string' && value.length <= 2048 && !Array.from(value).some(char => char <= ' ' || char === '\\')) {
    try {
      const url = new URL(value)
      if (/^https?:\/\//i.test(value) && ['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password) return
    } catch { /* Invalid absolute URL. */ }
  }
  return '请输入有效的 HTTP(S) 图片 URL（最多 2048 字，不含空格或账号密码）'
}

export function validateSeries(input: Pick<ContentSeries, 'name' | 'description' | 'style' | 'coverUrl' | 'avatarUrl'>) {
  for (const [key, max] of [['name', 100], ['description', 4000], ['style', 500]] as const) {
    if (typeof input[key] !== 'string' || !input[key].trim() || input[key].length > max)
      throw new Error(`系列 ${key} 必填，最多 ${max} 字`)
  }
  for (const key of ['coverUrl', 'avatarUrl'] as const) {
    const error = imageUrlError(input[key])
    if (error) throw new Error(`${key}: ${error}`)
  }
}

export function withSeries(db: Database, request: VideoRequest): VideoRequest {
  const { seriesContext: _ignored, ...clean } = request
  void _ignored
  if (request.seriesId === undefined) return clean
  const series = db.series?.find(row => row.id === request.seriesId)
  if (!series) throw new Error('系列不存在')
  return { ...clean, seriesContext: seriesContext(series) }
}
