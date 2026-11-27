import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { createServer, type Server, type IncomingMessage } from 'node:http'
import { randomBytes } from 'node:crypto'
import { LocModelProvider, wsEndpoint } from '../apps/server/src/ai/locmodel.provider'
import { AiError, encryptSecret } from '../apps/server/src/ai/transport'

const PORT = 19100
let server: Server
let wss: WebSocketServer
type Handler = (socket: WebSocket, frame: Record<string, unknown>, headers: IncomingMessage['headers']) => void
const handlers = new Map<string, Handler>()

process.env.AI_SECRET_KEY = randomBytes(32).toString('hex')
process.env.ALLOWED_AI_HOSTS = `127.0.0.1:${PORT}`

const service = (path = '', secret?: string) => ({
  kind: 'LOCOMODEL',
  baseUrl: `http://127.0.0.1:${PORT}${path}`,
  ...(secret ? { secretEncrypted: encryptSecret(secret) } : {}),
})

const article = (title: string, body: string) => JSON.stringify({ title, body, seriesName: '测试系列' })

const send = (socket: WebSocket, lines: (string | Record<string, unknown>)[]) => {
  for (const line of lines) socket.send((typeof line === 'string' ? line : JSON.stringify(line)) + '\n')
}

beforeAll(async () => {
  server = createServer()
  // One server for the whole suite: handlers are dispatched by URL pathname so
  // per-test WebSocketServers never race over the shared upgrade event.
  wss = new WebSocketServer({ server })
  wss.on('connection', (socket, request: IncomingMessage) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname
    const handler = handlers.get(path)
    if (!handler) return void socket.close()
    socket.on('message', raw => {
      const frame: unknown = JSON.parse(raw.toString())
      if (!frame || typeof frame !== 'object') return
      const value = frame as Record<string, unknown>
      if (value.type === 'ping') return void socket.send('{"type":"pong"}\n')
      if (value.type === 'generate') handler(socket, value, request.headers)
    })
  })
  await new Promise<void>(resolve => server!.listen(PORT, resolve))
})
afterAll(async () => {
  wss.close()
  await new Promise<void>(resolve => server!.close(() => resolve()))
})

/** Registers a path handler for the duration of one test; returns the unregister function. */
function onPath(path: string, handler: Handler) {
  handlers.set(path, handler)
  return () => { handlers.delete(path) }
}

describe('LocModelProvider', () => {
  it('normalizes http(s) base to ws(s) and appends /ws on a bare root', () => {
    expect(wsEndpoint('http://127.0.0.1:9000').toString()).toBe('ws://127.0.0.1:9000/ws')
    expect(wsEndpoint('https://lm.example.com/v1').toString()).toBe('wss://lm.example.com/v1')
    expect(wsEndpoint('ws://127.0.0.1:9000/custom').toString()).toBe('ws://127.0.0.1:9000/custom')
  })

  it('streams deltas and returns the parsed json result', async () => {
    const text = article('测试标题', '测试正文')
    const unregister = onPath('/gen1', (socket, frame) => {
      send(socket, [
        { type: 'start', requestId: frame.requestId, model: 'local' },
        { type: 'delta', requestId: frame.requestId, text: text.slice(0, 5) },
        { type: 'delta', requestId: frame.requestId, text: text.slice(5) },
        { type: 'done', requestId: frame.requestId },
      ])
    })
    const deltas: string[] = []
    const output = await new LocModelProvider().generate(service('/gen1'), 'local',
      { prompt: '写一篇文章', mode: 'json' }, AbortSignal.timeout(5_000), async chunk => { deltas.push(chunk) })
    expect(output.text).toBe(text)
    expect(output.result).toEqual({ title: '测试标题', body: '测试正文', seriesName: '测试系列' })
    expect(deltas.join('')).toBe(text)
    unregister()
  })

  it('accepts an explicit result object on the done frame', async () => {
    const unregister = onPath('/gen2', (socket, frame) => {
      send(socket, [
        { type: 'delta', requestId: frame.requestId, text: '{}' },
        { type: 'done', requestId: frame.requestId, result: { title: '标题2', body: '正文2', seriesName: '系列2' } },
      ])
    })
    const output = await new LocModelProvider().generate(service('/gen2'), 'local', { prompt: 'x', mode: 'json' }, AbortSignal.timeout(5_000))
    expect(output.result).toMatchObject({ title: '标题2', body: '正文2', seriesName: '系列2' })
    unregister()
  })

  it('sends the Authorization header from the encrypted secret', async () => {
    let auth: string | undefined
    const unregister = onPath('/gen3', (socket, frame, headers) => {
      auth = headers.authorization
      send(socket, [
        { type: 'delta', requestId: frame.requestId, text: 'ok' },
        { type: 'done', requestId: frame.requestId },
      ])
    })
    await new LocModelProvider().generate(service('/gen3', 'my-secret'), 'local', { prompt: 'x' }, AbortSignal.timeout(5_000))
    expect(auth).toBe('Bearer my-secret')
    unregister()
  })

  it('propagates server error frames as AiError', async () => {
    const unregister = onPath('/gen4', (socket, frame) => {
      send(socket, [{ type: 'error', requestId: frame.requestId, code: 'RATE_LIMITED' }])
    })
    await expect(new LocModelProvider().generate(service('/gen4'), 'local', { prompt: 'x', mode: 'json' }, AbortSignal.timeout(5_000)))
      .rejects.toMatchObject({ code: 'RATE_LIMITED' })
    unregister()
  })

  it('rejects truncated streams', async () => {
    const unregister = onPath('/gen5', (socket, frame) => { void frame; void socket.close() })
    await expect(new LocModelProvider().generate(service('/gen5'), 'local', { prompt: 'x' }, AbortSignal.timeout(5_000)))
      .rejects.toBeInstanceOf(AiError)
    unregister()
  })

  it('cancels cleanly when the signal aborts', async () => {
    const unregister = onPath('/gen6', () => { /* simulate long generation: no reply */ })
    const controller = new AbortController()
    const pending = new LocModelProvider().generate(service('/gen6'), 'local', { prompt: 'x' }, controller.signal)
    setTimeout(() => controller.abort(), 100)
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
    unregister()
  })

  it('rejects hosts outside ALLOWED_AI_HOSTS', async () => {
    await expect(new LocModelProvider().generate({ kind: 'LOCOMODEL', baseUrl: `http://127.0.0.1:${PORT + 1}` }, 'local', { prompt: 'x' }, AbortSignal.timeout(5_000)))
      .rejects.toMatchObject({ code: 'HOST_NOT_ALLOWED' })
  })
})