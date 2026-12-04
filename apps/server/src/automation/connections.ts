import { record } from '../ai/mapping'
import { readBounded, validateBaseUrl } from '../ai/transport'
import { text } from '../common/input'
import type { Connection, Reference } from './engine'

export class FactoryConnections {
  protected credential(userId: string, connection: Connection): string | undefined {
    try {
      const credentials: unknown = JSON.parse(process.env.FACTORY_CREDENTIALS_JSON ?? '{}')
      const own = record(credentials) ? credentials[userId] : undefined
      const value = record(own) ? own[connection.credentialRef] : undefined
      return record(value) && value.baseUrl === connection.baseUrl && value.path === connection.path &&
        (value.account ?? '') === (connection.account ?? '') && typeof value.token === 'string' && value.token
        ? value.token : undefined
    } catch { return undefined }
  }

  protected async http(userId: string, connection: Connection, body?: unknown, key?: string) {
    const base = validateBaseUrl(connection.baseUrl, process.env.FACTORY_ALLOWED_HOSTS ?? '')
    const token = this.credential(userId, connection)
    if (!token) throw new Error('NOT_CONFIGURED: 接入授权')
    if (!connection.path.startsWith('/') || connection.path.startsWith('//') || /[\\#]/.test(connection.path)) throw new Error('无效接入路径')
    const url = new URL(base.toString().replace(/\/$/, '') + connection.path)
    if (url.origin !== base.origin || url.protocol !== 'https:') throw new Error('仅允许白名单 HTTPS 接入')
    const response = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!response.ok) throw new Error(`接入 HTTP ${response.status}`)
    return JSON.parse((await readBounded(response, 1024 * 1024)).toString('utf8')) as unknown
  }

  collect(userId: string, source: Connection, query: string): Promise<Reference[]>
  collect(userId: string, source: Connection, query: string, allowMissingUrl: true): Promise<(Omit<Reference, 'url'> & { url?: string })[]>
  async collect(userId: string, source: Connection, query: string, allowMissingUrl = false) {
    const data = await this.http(userId, source, query ? { query, limit: 10 } : undefined)
    if (!record(data) || !Array.isArray(data.items)) throw new Error('来源契约要求 {items:[{title,url,summary}]}')
    return data.items.slice(0, 10).map(item => {
      if (!record(item)) throw new Error('来源格式无效')
      const missing = item.url == null || item.url === ''
      const url = allowMissingUrl && missing ? undefined : text(item.url, 'url', 2048)
      if (url !== undefined) {
        const parsed = new URL(url)
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('来源 URL 无效')
      }
      return { title: text(item.title, 'title', 500), ...(url && { url }), summary: text(item.summary, 'summary', 4000),
        ...(typeof item.publishedAt === 'string' ? { publishedAt: item.publishedAt } : {}),
        ...(typeof item.heat === 'number' && Number.isFinite(item.heat) ? { heat: item.heat } : {}) }
    })
  }
}
