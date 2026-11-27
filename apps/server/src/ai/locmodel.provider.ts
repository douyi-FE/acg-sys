// LocModel WebSocket text provider.
//
// The LocModel service exposes article generation over a WebSocket. One
// connection carries one generation; the protocol is JSON frames:
//   client -> { type: 'generate', requestId, model, prompt, mode }
//            { type: 'ping' }
//   server -> { type: 'start',  requestId, model? }
//             { type: 'delta',  requestId, text }        // text deltas only
//             { type: 'done',   requestId, result? }     // optional final JSON object
//             { type: 'error',  requestId, code?, message? }
//             { type: 'pong' }
import WebSocket from 'ws'
import { randomUUID } from 'node:crypto'
import { AiError, decryptSecret, validateBaseUrl, type Endpoint } from './transport'
import { record } from './mapping'

const MAX_OUTPUT = 4_000_000
const MAX_FRAME = 1_000_000
const HEARTBEAT_MS = 20_000

/** http(s)/ws(s) base URL -> WebSocket endpoint; a bare root appends /ws. */
export function wsEndpoint(baseUrl: string): URL {
  const base = new URL(baseUrl)
  base.protocol = base.protocol === 'https:' ? 'wss:' : base.protocol === 'http:' ? 'ws:' : base.protocol
  if (base.pathname === '/' || base.pathname === '') base.pathname = '/ws'
  return base
}

/** Optional HTTP management side of a LocModel service (health/models discovery). */
export function httpEndpoint(baseUrl: string): URL {
  const base = new URL(baseUrl)
  base.protocol = base.protocol === 'wss:' ? 'https:' : base.protocol === 'ws:' ? 'http:' : base.protocol
  return base
}

type Generation = { text: string; result: unknown }

export class LocModelProvider {
  /** Text generation; json mode parses the accumulated text once done. */
  async generate(service: Endpoint & { kind: string }, model: string, input: unknown, signal: AbortSignal, delta?: (text: string) => Promise<void>): Promise<Generation> {
    if (!record(input)) throw new AiError('INVALID_INPUT')
    if (typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 100_000) throw new AiError('INVALID_PROMPT')
    if (input.mode !== undefined && input.mode !== 'ordinary' && input.mode !== 'json') throw new AiError('INVALID_MODE')
    const mode = input.mode ?? 'ordinary'
    const doneResult = await this.connect(service, signal, {
      onOpen: requestId => ({ type: 'generate', requestId, model, prompt: input.prompt, mode }),
      onDelta: delta,
    })
    if (!doneResult.text && !record(doneResult.result)) throw new AiError('EMPTY_GENERATION')
    let result: unknown = doneResult.text
    if (record(doneResult.result)) result = doneResult.result
    else if (mode === 'json') {
      try { result = JSON.parse(doneResult.text) } catch { throw new AiError('INVALID_JSON_OUTPUT') }
    }
    return { text: doneResult.text, result }
  }

  /** Lightweight liveness probe: connect, then close once the handshake succeeds. */
  async probe(service: Endpoint & { kind: string }) {
    await this.connect(service, AbortSignal.timeout(5_000), { probe: true })
    return { ok: true }
  }

  private connect(
    service: Endpoint & { kind: string },
    signal: AbortSignal,
    hooks: { onOpen?: (requestId: string) => Record<string, unknown>; onDelta?: (text: string) => Promise<void>; probe?: boolean },
  ): Promise<{ text: string; result: unknown }> {
    // Reuse the HTTP allowlist so a WebSocket target cannot bypass HOST_NOT_ALLOWED.
    validateBaseUrl(service.baseUrl)
    const url = wsEndpoint(service.baseUrl)
    const secret = decryptSecret(service.secretEncrypted)
    const requestId = randomUUID()
    let text = ''
    let buffered = ''
    let settled = false
    let doneResult: unknown
    return new Promise((resolve, reject) => {
      const finish = (error?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer); clearInterval(heartbeat); signal.removeEventListener('abort', onAbort)
        socket.removeAllListeners(); socket.close()
        if (error) reject(error)
        else resolve({ text, result: doneResult })
      }
      const fail = (error: Error) => finish(error)
      const onAbort = () => fail(new AiError(signal.aborted ? 'CANCELLED' : 'TIMEOUT'))
      const append = async (chunk: unknown) => {
        if (typeof chunk !== 'string') return
        text += chunk
        if (text.length > MAX_OUTPUT) throw new AiError('OUTPUT_TOO_LARGE')
        await hooks.onDelta?.(chunk)
      }
      const handle = (item: Record<string, unknown>) => {
        if (item.type === 'ping') { try { socket.send(JSON.stringify({ type: 'pong' })) } catch { /* closing */ } return }
        if (item.type === 'pong' || item.type === 'status' || item.type === 'notice') return
        if (item.type !== undefined && item.requestId !== undefined && item.requestId !== requestId) return
        if (item.type === 'start') return
        if (item.type === 'error') {
          const code = typeof item.code === 'string' && item.code ? item.code.slice(0, 80) : 'PROVIDER_STREAM_ERROR'
          fail(new AiError(code)); return
        }
        if (item.type === 'done') { doneResult = record(item.result) ? item.result : doneResult; finish(); return }
        if (item.type === 'delta') { void append(item.text).catch(fail); return }
        // Defensive: typeless frames are treated as raw text deltas.
        void append(item.text ?? item).catch(fail)
      }
      const socket = new WebSocket(url, { headers: secret ? { Authorization: `Bearer ${secret}` } : {} })
      const timer = setTimeout(() => fail(new AiError('TIMEOUT')), 180_000)
      signal.addEventListener('abort', onAbort, { once: true })
      const heartbeat = setInterval(() => { try { socket.send(JSON.stringify({ type: 'ping' })) } catch { /* closing */ } }, HEARTBEAT_MS)
      socket.on('open', () => {
        if (hooks.probe) return finish()
        if (!hooks.onOpen) return fail(new AiError('INVALID_INPUT'))
        try { socket.send(JSON.stringify(hooks.onOpen(requestId))) } catch (error) { fail(error instanceof Error ? error : new AiError('INVALID_INPUT')) }
      })
      socket.on('message', raw => {
        if (settled) return
        buffered += raw.toString()
        if (buffered.length > MAX_FRAME) return fail(new AiError('STREAM_FRAME_TOO_LARGE'))
        let position: number
        while ((position = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, position); buffered = buffered.slice(position + 1)
          if (!line.trim()) continue
          let item: unknown
          try { item = JSON.parse(line) } catch { return fail(new AiError('INVALID_STREAM_FRAME')) }
          if (!record(item)) return fail(new AiError('INVALID_STREAM_FRAME'))
          handle(item)
          if (settled) return
        }
      })
      socket.on('error', error => fail(error))
      socket.on('close', () => fail(new AiError('TRUNCATED_STREAM')))
    })
  }
}