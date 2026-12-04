import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import { AiService } from '../apps/server/src/ai/ai.service'
import { encryptSecret } from '../apps/server/src/ai/transport'
import { DatabaseService } from '../apps/server/src/database/database.service'
import { ProductionTextCalls, TextCallsController } from '../apps/server/src/production/text-calls'

const call = { operationId: 'op', taskId: '3A-analysis', userId: 'owner', modelId: 'm', prompt: '写一篇文章' }
let root: string, db: DatabaseService, calls: ProductionTextCalls, ws: WebSocketServer
let frames: { model: string; prompt: string; requestId: string }[], auth: string | undefined
let receive: (socket: WebSocket) => void
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'text-calls-'))
  db = new DatabaseService({ root })
  calls = new ProductionTextCalls(db)
  ws = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(ws, 'listening')
  const addr = ws.address()
  if (typeof addr !== 'object' || !addr) throw new Error('missing port')
  const host = `127.0.0.1:${addr.port}`
  vi.stubEnv('ALLOWED_AI_HOSTS', host)
  vi.stubEnv('AI_SECRET_KEY', 'ab'.repeat(32))
  frames = []
  ws.on('connection', (socket, req) => {
    auth = req.headers.authorization
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString())
      if (frame.type !== 'generate') return
      frames.push(frame)
      receive(socket)
    })
  })
  db.task.create({ data: { id: call.taskId, userId: call.userId } })
  db.aIService.create({ data: { id: 's', kind: 'LOCOMODEL', enabled: true, baseUrl: `ws://${host}`, secretEncrypted: encryptSecret('only-on-wire') } })
  db.aIModel.create({ data: { id: 'm', remoteId: 'real-model', serviceId: 's', enabled: true } })
})
afterEach(async () => {
  vi.useRealTimers()
  for (const socket of ws.clients) socket.terminate()
  await new Promise<void>(resolve => ws.close(() => resolve()))
  await db.onModuleDestroy()
  rmSync(root, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

async function restart() {
  await db.onModuleDestroy()
  db = new DatabaseService({ root })
  calls = new ProductionTextCalls(db)
}

it('shares an in-flight generation, persists the result and restricts receipts to the owner', async () => {
  let release!: () => void
  receive = socket => { release = () => socket.send('{"type":"delta","text":"正文"}\n{"type":"done"}\n') }
  const first = calls.run(call)
  await vi.waitFor(() => expect(frames).toHaveLength(1))
  const second = new ProductionTextCalls(db).run(call)
  const row = calls.receipt('op', 'owner')
  expect(row).toMatchObject({ requestDigest: createHash('sha256').update(call.prompt).digest('hex'),
    promptLength: Buffer.byteLength(call.prompt), productionText: true, serviceId: 's', clientRequestId: frames[0]!.requestId,
    remoteTaskId: null, submissionStatus: 'SENDING', remoteQuerySupported: false, remoteQueryStatus: 'UNSUPPORTED', status: 'SUBMITTING' })
  expect(JSON.stringify(row)).not.toContain(call.prompt)
  expect(frames[0]).toMatchObject({ model: 'real-model', prompt: call.prompt })
  expect(auth).toBe('Bearer only-on-wire')
  expect(JSON.stringify(row)).not.toMatch(/secretEncrypted|only-on-wire|v1\./)
  await expect(calls.run({ ...call, prompt: 'other' })).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' })
  release()
  expect(await Promise.all([first, second])).toEqual(['正文', '正文'])
  await restart()
  db.aIModel.delete({ where: { id: 'm' } })
  expect(await calls.run(call)).toBe('正文')
  expect(db.execution.count()).toBe(1)
  expect(frames).toHaveLength(1)
  const controller = new TextCallsController(calls)
  const req = (id: string) => ({ user: { id, permissions: ['executions.manage'] } }) as Parameters<typeof controller.receipt>[0]
  expect(controller.receipt(req('owner'), 'op')).toMatchObject({ status: 'SUCCESS', output: { text: '正文' },
    submissionStatus: 'ACKNOWLEDGED', remoteStatus: 'DONE', resultPersistenceStatus: 'PERSISTED', remoteTaskId: null })
  expect(() => controller.receipt(req('other'), 'op')).toThrow('NOT_FOUND')
})

it.each(['disconnect', 'timeout', 'rejected', 'unsent'])('persists %s outcomes without duplicate sends', async mode => {
  if (mode === 'unsent') vi.stubEnv('ALLOWED_AI_HOSTS', '')
  if (mode === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let received!: () => void
  const started = new Promise<void>(resolve => { received = resolve })
  receive = socket => {
    received()
    if (mode === 'disconnect') socket.terminate()
    if (mode === 'rejected') socket.send('{"type":"error","code":"BUSY"}\n')
  }
  const unknown = mode === 'disconnect' || mode === 'timeout'
  const code = unknown ? 'UNKNOWN_OUTCOME' : mode === 'unsent' ? 'HOST_NOT_ALLOWED' : 'BUSY'
  const outcome = expect(calls.run(call)).rejects.toMatchObject({ code, operationId: 'op' })
  if (mode === 'timeout') {
    await started
    await vi.advanceTimersByTimeAsync(179_999)
    expect(calls.receipt('op', 'owner').status).toBe('SUBMITTING')
    await vi.advanceTimersByTimeAsync(1)
    vi.useRealTimers()
  }
  await outcome
  await restart()
  await expect(calls.run(call)).rejects.toMatchObject({ code, operationId: 'op' })
  expect(calls.receipt('op', 'owner')).toMatchObject({
    status: unknown ? 'UNKNOWN_OUTCOME' : 'FAILED', error: { code, retrySafe: mode === 'unsent' },
    submissionStatus: unknown ? 'UNKNOWN' : mode === 'unsent' ? 'NOT_SUBMITTED' : 'ACKNOWLEDGED',
    remoteStatus: unknown ? 'UNKNOWN' : mode === 'unsent' ? 'NOT_STARTED' : 'FAILED',
    resultPersistenceStatus: 'NOT_PERSISTED',
  })
  expect(frames).toHaveLength(mode === 'unsent' ? 0 : 1)
})

it('records remote acknowledgement only from matching frames and completes a frozen call', async () => {
  db.aIService.update({ where: { id: 's' }, data: { name: 'Local' } })
  const modelSnapshot = { serviceId: 's', remoteModelId: 'real-model', providerName: 'Local' }
  let finish!: () => void
  receive = socket => {
    socket.send('{"type":"start","requestId":"wrong","taskId":"ignored"}\n')
    socket.send(JSON.stringify({ type: 'start', requestId: frames[0]!.requestId, taskId: 'job-27' }) + '\n')
    finish = () => socket.send('{"type":"done","result":{"article":"稿"}}\n')
  }
  const result = calls.run({ ...call, modelSnapshot })
  await vi.waitFor(() => expect(calls.receipt('op', 'owner')).toMatchObject({
    remoteTaskId: 'job-27', submissionStatus: 'ACKNOWLEDGED', remoteStatus: 'RUNNING', status: 'RUNNING',
  }))
  finish()
  expect(await result).toBe('{"article":"稿"}')
  await restart()
  db.aIModel.update({ where: { id: 'm' }, data: { remoteId: 'changed' } })
  expect(await calls.run({ ...call, modelSnapshot })).toBe('{"article":"稿"}')
  await expect(calls.run({ ...call, operationId: 'new', modelSnapshot })).rejects.toMatchObject({ code: 'MODEL_SNAPSHOT_MISMATCH' })
  expect(calls.receipt('new', 'owner')).toMatchObject({ submissionStatus: 'NOT_SUBMITTED', clientRequestId: null, error: { retrySafe: true } })
  expect(frames).toHaveLength(1)
})

it('redacts URL credentials, paths, query and fragment even on preflight failure', async () => {
  db.aIService.update({ where: { id: 's' }, data: { baseUrl: 'ws://u:password@localhost/private?token=secret#fragment' } })
  await expect(calls.run(call)).rejects.toMatchObject({ code: 'HOST_NOT_ALLOWED' })
  const row = calls.receipt('op', 'owner')
  expect(row).toMatchObject({ configSnapshot: { baseUrl: 'ws://localhost' }, submissionStatus: 'NOT_SUBMITTED' })
  expect(JSON.stringify(row)).not.toMatch(/password|token=|private|fragment|secretEncrypted/)
})

it.each(['delta', 'result', 'size'])('blocks %s output before persisting its contents', async mode => {
  receive = socket => {
    if (mode === 'size') {
      const delta = JSON.stringify({ type: 'delta', text: '文'.repeat(300_000) }) + '\n'
      for (let i = 0; i < 4; i++) socket.send(delta)
      socket.send(JSON.stringify({ type: 'delta', text: '文'.repeat(150_000) }) + '\n{"type":"done"}\n')
    } else if (mode === 'delta') {
      socket.send(JSON.stringify({ type: 'delta', text: 'aBcD'.repeat(100) }) + '\n{"type":"done"}\n')
    } else {
      socket.send('{"type":"done","result":{"image":"data:image/png;base64,AQID"}}\n')
    }
  }
  await expect(calls.run(call)).rejects.toMatchObject({ code: mode === 'size' ? 'UNKNOWN_OUTCOME' : 'BASE64_OUTPUT' })
  expect(calls.receipt('op', 'owner')).toMatchObject({ output: null, resultPersistenceStatus: 'NOT_PERSISTED',
    error: { cause: mode === 'size' ? 'OUTPUT_TOO_LARGE' : 'BASE64_OUTPUT' } })
})

it('recovers interrupted operations without legacy claim or cancellation on a 3A analysis task', async () => {
  for (const status of ['QUEUED', 'SUBMITTING']) {
    db.execution.create({ data: { ...call, operationId: status, id: status, serviceId: 's', productionText: true, status } })
  }
  await restart()
  const legacy = new AiService(db)
  try {
    await legacy.onModuleInit()
    for (const status of ['QUEUED', 'SUBMITTING']) {
      await expect(legacy.cancel({ id: 'owner' }, status)).rejects.toThrow('FORBIDDEN')
      expect(db.execution.findUnique({ where: { id: status } }).status).toBe(status)
    }
    expect(await legacy.taskEvents({ id: 'owner' }, call.taskId)).toEqual([])
    await expect(calls.run({ ...call, operationId: 'SUBMITTING' })).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', operationId: 'SUBMITTING' })
    expect(calls.receipt('QUEUED', 'owner')).toMatchObject({ status: 'FAILED', error: { code: 'NOT_SENT', retrySafe: true } })
    expect(frames).toHaveLength(0)
  } finally { legacy.onModuleDestroy() }
})

it('upgrades a legacy success and keeps the digest conflict check after restart', async () => {
  db.execution.create({ data: { ...call, productionText: true, status: 'SUCCESS', output: { text: '旧结果' },
    providerRequestId: 'client-only', configSnapshot: { baseUrl: 'ws://u:key@localhost/private?k=secret' } } })
  expect(await calls.run(call)).toBe('旧结果')
  await restart()
  const row = calls.receipt('op', 'owner')
  expect(row).toMatchObject({ clientRequestId: 'client-only', remoteTaskId: null, resultPersistenceStatus: 'PERSISTED' })
  expect(JSON.stringify(row)).not.toMatch(/写一篇文章|key@|k=secret/)
  await expect(calls.run({ ...call, prompt: '同长另文稿' })).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' })
  expect(frames).toHaveLength(0)
})

it('preserves the done receipt when the result write fails, without replaying generation', async () => {
  receive = socket => socket.send('{"type":"done","taskId":"remote-9","result":{"text":"正文"}}\n')
  const update = db.execution.update.bind(db.execution)
  const fault = vi.spyOn(db.execution, 'update').mockImplementation(args => {
    if (args.data.resultPersistenceStatus === 'PERSISTED') throw new Error('result write interrupted')
    return update(args)
  })
  try {
    await expect(calls.run(call)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', operationId: 'op' })
  } finally { fault.mockRestore() }
  await restart()
  await expect(calls.run(call)).rejects.toMatchObject({ code: 'UNKNOWN_OUTCOME', operationId: 'op' })
  expect(calls.receipt('op', 'owner')).toMatchObject({ remoteTaskId: 'remote-9', remoteStatus: 'DONE',
    submissionStatus: 'ACKNOWLEDGED', resultPersistenceStatus: 'NOT_PERSISTED', output: null })
  expect(frames).toHaveLength(1)
})
