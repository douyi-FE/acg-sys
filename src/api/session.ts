import type { Session } from '../types/server'

let token = ''
let epoch = 0
let refreshing: Promise<void> | undefined
let signedOut = false
export function aiErrorMessage(code: string, fallback: string): string {
  const messages: Record<string, string> = {
    QUALITY_BUSY: '当前服务进程正在评审其他内容，本次请求未执行，请稍后手动重试。',
    OLLAMA_CAPABILITIES_UNCONFIRMED_UPGRADE_REQUIRED: '无法确认 Ollama 模型能力：/api/show 未返回有效 capabilities，可能为旧版本。请升级 Ollama 并检查该接口返回 completion 后重试；发现模型不代表支持文字生成。',
    TEXT_COMPLETION_CAPABILITY_REQUIRED: '该模型未声明 completion 文字能力，不能用于文字生成或评审；请选择支持 completion 的模型，embedding 模型不可替代。',
    STORYBOARD_STORY_REQUIRED: '请提供待改编故事正文（1–60000 字），再生成分镜文本。',
  }
  return messages[code] ?? fallback
}
export const clearToken = () => { token = ''; epoch++ }
export const setToken = (value?: string) => { signedOut = false; token = value ?? ''; epoch++ }
export const endSession = () => { signedOut = true; clearToken() }

export async function unwrap<T>(response: Response): Promise<T> {
  const payload = await response.json().catch(() => null)
  if (!response.ok) {
    const message = payload?.error?.message ?? payload?.message ?? `HTTP ${response.status}`
    const error = new Error(aiErrorMessage(payload?.error?.code ?? payload?.code ?? message, message))
    Object.assign(error, { status: response.status, code: payload?.error?.code })
    throw error
  }
  if (!payload || !Object.prototype.hasOwnProperty.call(payload, 'data')) {
    throw new Error('后端响应缺少 data 信封')
  }
  return payload.data as T
}

export async function refreshToken(): Promise<void> {
  if (signedOut) throw new Error('已退出登录，请重新登录')
  if (!refreshing) {
    const started = epoch
    refreshing = (async () => {
      const response = await fetch('/api/auth/refresh', {
        method: 'POST', credentials: 'same-origin', redirect: 'error',
        signal: AbortSignal.timeout(15000),
      })
      const data = normalizeSession(await unwrap<Session>(response))
      if (started !== epoch) throw new Error('会话已发生变化，请重试')
      if (!data.token) throw new Error('刷新响应缺少 token')
      token = data.token
    })().catch((error: unknown) => {
      if (started === epoch) clearToken()
      throw error
    }).finally(() => { refreshing = undefined })
  }
  return refreshing
}
export async function restoreSession(): Promise<void> {
  if (signedOut) return
  const started = epoch
  const response = await fetch('/api/auth/refresh', {
    method: 'POST', credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(15000),
  })
  if (started !== epoch) return
  if (response.status === 401) { clearToken(); return }
  const data = normalizeSession(await unwrap<Session>(response))
  if (started !== epoch) return
  if (!data.token) throw new Error('刷新响应缺少 token')
  setToken(data.token)
}

/** 仅向同源 /api 发送 bearer，refresh cookie 不交给 JavaScript。 */
export async function sessionFetch(path: string, init: RequestInit = {}, retry = true): Promise<Response> {
  if (!path.startsWith('/api/') || /[\\#]/.test(path)) throw new Error('只允许同源后端 API')
  const started = epoch
  const send = () => {
    const headers = new Headers(init.headers)
    if (token) headers.set('Authorization', `Bearer ${token}`)
    return fetch(path, {
      ...init, headers, credentials: 'same-origin', redirect: 'error',
      signal: init.signal ?? AbortSignal.timeout(30000),
    })
  }
  const response = await send()
  if (started !== epoch && path !== '/api/auth/logout') throw new Error('会话已发生变化，请重试')
  if (response.status !== 401 || !retry) return response
  await refreshToken()
  return send()
}

export async function serverRequest<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  return unwrap<T>(await sessionFetch(`/api${path}`, {
    method, signal,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, !path.startsWith('/auth/')))
}

export function normalizeSession(value: Session | (Session['user'] & {
  role?: string | { id: string; name: string }
  permissions?: string[]
  accessToken?: string
  forceChangePassword?: boolean
})): Session {
  if ('user' in value && (value.user === null || typeof value.user === 'object')) return value as Session
  const row = value as Session['user'] & { role?: string | { id: string; name: string }; permissions?: string[]; accessToken?: string; forceChangePassword?: boolean }
  return {
    user: row ? { id: row.id, username: row.username, nickname: row.nickname, email: row.email, displayName: row.nickname || row.username, mustChangePassword: row.forceChangePassword } : null,
    role: typeof row?.role === 'object' ? row.role : row?.role ? { id: row.role, name: row.role } : null,
    permissions: row?.permissions ?? [],
    token: row?.accessToken,
  }
}

export async function assetBlob(id: string): Promise<Blob> {
  const response = await sessionFetch(`/api/assets/${encodeURIComponent(id)}/content`)
  if (!response.ok) throw new Error(`资产读取失败：HTTP ${response.status}`)
  return response.blob()
}
