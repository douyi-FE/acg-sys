import 'reflect-metadata'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import type { Response } from 'express'
import { DatabaseService } from '../apps/server/src/database/database.service'
import type { AIService, Execution } from '../apps/server/src/database/types'
import { AssetsController } from '../apps/server/src/resources/resource.controllers'
import { AssetController } from '../apps/server/src/ai/ai.controller'
import { AiService } from '../apps/server/src/ai/ai.service'
import { AiTransport } from '../apps/server/src/ai/transport'
import { ImageAssetImporter } from '../apps/server/src/assets/image-import.service'
import { assetProjection } from '../apps/server/src/common/projections'
import type { RequestUser } from '../apps/server/src/common/permissions'

// Only locally synthesized bytes are read/written, always beneath a unique temp root.
function syntheticPNG() {
  function crc(bytes: Buffer) {
    let value = 0xffffffff
    for (const byte of bytes) {
      value ^= byte
      for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0)
    }
    return (value ^ 0xffffffff) >>> 0
  }
  function chunk(type: string, data: Buffer) {
    const result = Buffer.alloc(data.length + 12)
    result.writeUInt32BE(data.length); result.write(type, 4); data.copy(result, 8)
    result.writeUInt32BE(crc(result.subarray(4, -4)), result.length - 4)
    return result
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(2, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, 10, 20, 30, 255, 50, 60, 70, 128]))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
const identity = { role: 'USER', roleId: 'user-role', forceChangePassword: false, tokenVersion: 0 }
const owner: RequestUser = { ...identity, id: 'owner', username: 'owner', permissions: ['assets.read', 'assets.create', 'assets.update', 'assets.delete'] }
const stranger: RequestUser = { ...identity, id: 'stranger', username: 'stranger', permissions: ['assets.read'] }
const manager: RequestUser = { ...identity, id: 'manager', username: 'manager', permissions: ['assets.read', 'assets.manage'] }
const request = (user: RequestUser) => ({ user }) as Parameters<AssetsController['list']>[0]
type RemoteFile = { nodeId: string; filename: string; subfolder: string; type: string }
type ArchiveAccess = {
  archive(execution: Execution & { service: AIService }, file: RemoteFile, signal: AbortSignal): Promise<{ id: string; url: string }>
}
function mockResponse() {
  const received: { content?: Buffer; download?: Buffer } = {}
  const response = {
    setHeader: vi.fn(),
    type: vi.fn(),
    sendFile: vi.fn((path: string) => { received.content = readFileSync(path) }),
    download: vi.fn((path: string) => { received.download = readFileSync(path) }),
  }
  return { response, received, asResponse: response as unknown as Response }
}

let root: string, assetRoot: string, db: DatabaseService, ai: AiService
let assets: AssetsController, files: AssetController
let network: MockInstance<AiTransport['request']>
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'acg-asset-compat-')))
  assetRoot = join(root, 'assets')
  mkdirSync(assetRoot)
  vi.stubEnv('AI_ASSET_ROOT', assetRoot)
  // Fail closed on any accidental transport/fetch invocation; never initialize the worker.
  network = vi.spyOn(AiTransport.prototype, 'request').mockImplementation(async () => {
    throw new Error('Network is forbidden in asset compatibility tests')
  })
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('fetch is forbidden') }))
  db = new DatabaseService({ root: join(root, 'db') })
  ai = new AiService(db)
  assets = new AssetsController(db)
  files = new AssetController(ai)
})
afterEach(async () => {
  try {
    expect(network).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  } finally {
    ai?.onModuleDestroy()
    await db?.onModuleDestroy()
    vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals()
    if (root) rmSync(root, { recursive: true, force: true })
  }
})

function legacy(id = 'legacy', extra: Record<string, unknown> = {}) {
  const path = join(assetRoot, `${id}.png`)
  writeFileSync(path, syntheticPNG())
  return db.asset.create({ data: {
    id, userId: owner.id, name: 'comfyui-output.png', type: 'image', mimeType: 'image/png',
    storagePath: path, isPublic: false, metadata: { provider: 'comfyui', archiveStatus: 'SAVED', sourceKey: 'legacy-key' },
    ...extra,
  } })
}
async function readable(id: string, user = owner) {
  const found = await ai.asset(user, id)
  const content = mockResponse(), download = mockResponse()
  await files.content(request(user), id, content.asResponse)
  await files.download(request(user), id, download.asResponse)
  expect(content.response.sendFile).toHaveBeenCalledWith(found.path)
  expect(content.response.type).toHaveBeenCalledWith('image/png')
  expect(content.response.setHeader).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff')
  expect(content.response.setHeader).toHaveBeenCalledWith('Content-Security-Policy', "default-src 'none'; sandbox")
  expect(content.response.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store')
  expect(download.response.download).toHaveBeenCalledWith(found.path, found.asset.name)
  expect(content.received.content).toEqual(syntheticPNG())
  expect(download.received.download).toEqual(syntheticPNG())
  return found
}

describe('asset import compatibility — real temporary FileStore, direct controllers', () => {
  it('reads and downloads a persisted legacy ComfyUI row without adding hashes', async () => {
    const row = legacy()
    expect(row).not.toHaveProperty('sha256')
    await db.onModuleDestroy()
    db = new DatabaseService({ root: join(root, 'db') })
    ai = new AiService(db); assets = new AssetsController(db); files = new AssetController(ai)
    const before = readFileSync(join(root, 'db', 'asset.json'), 'utf8')
    const found = await readable(row.id)
    expect(found.asset.metadata).toEqual(row.metadata)
    expect(found.asset).not.toHaveProperty('sha256')
    expect(readFileSync(join(root, 'db', 'asset.json'), 'utf8')).toBe(before)
    expect(await assets.one(request(owner), row.id)).toMatchObject({
      id: row.id, storagePath: null, metadata: row.metadata, revision: 0,
    })
    expect(await assets.one(request(owner), row.id)).not.toHaveProperty('sha256')
  })

  it('enforces private ownership for read/download/detail and includes only accessible list rows', async () => {
    const privateRow = legacy('private'), publicRow = legacy('public', { isPublic: true })
    expect((await assets.list(request(stranger))).map(row => row.id)).toEqual([publicRow.id])
    expect((await assets.list(request(owner))).map(row => row.id).sort()).toEqual(['private', 'public'])
    expect((await assets.list(request(manager))).map(row => row.id).sort()).toEqual(['private', 'public'])
    await expect(ai.asset(stranger, privateRow.id)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(assets.one(request(stranger), privateRow.id)).rejects.toMatchObject({ status: 404 })
    for (const method of ['content', 'download'] as const) {
      const response = mockResponse()
      await expect(files[method](request(stranger), privateRow.id, response.asResponse)).rejects.toMatchObject({ code: 'FORBIDDEN' })
      expect(response.response.sendFile).not.toHaveBeenCalled()
      expect(response.response.download).not.toHaveBeenCalled()
      expect(response.response.setHeader).not.toHaveBeenCalled()
    }
    await readable(privateRow.id, manager)
    await readable(publicRow.id, stranger)
    const publicView = await assets.one(request(stranger), publicRow.id)
    expect(publicView).toMatchObject({ userId: '', taskId: null, executionId: null, metadata: {}, storagePath: null })
    await expect(ai.asset(owner, 'missing')).rejects.toMatchObject({ code: 'FORBIDDEN' })
    const unready = await assets.create(request(owner), { name: 'metadata-only', type: 'image' })
    await expect(ai.asset(owner, unready.id)).rejects.toMatchObject({ code: 'ASSET_NOT_READY' })
  })

  it('rejects traversal, prefix-sibling paths, root/directories and symlink escapes', async () => {
    const sibling = join(root, 'assets-other'); mkdirSync(sibling)
    const outside = join(sibling, 'outside.png'); writeFileSync(outside, syntheticPNG())
    const directory = join(assetRoot, 'directory'); mkdirSync(directory)
    const link = join(assetRoot, 'escape.png'); symlinkSync(outside, link)
    const paths = [outside, join(assetRoot, '..', 'assets-other', 'outside.png'), assetRoot, directory, link]
    for (const [index, path] of paths.entries()) {
      const row = legacy(`unsafe-${index}`, { storagePath: path })
      await expect(ai.asset(owner, row.id)).rejects.toMatchObject({ code: 'INVALID_ASSET_PATH' })
      for (const method of ['content', 'download'] as const) {
        const response = mockResponse()
        await expect(files[method](request(owner), row.id, response.asResponse)).rejects.toMatchObject({ code: 'INVALID_ASSET_PATH' })
        expect(response.response.sendFile).not.toHaveBeenCalled()
        expect(response.response.download).not.toHaveBeenCalled()
      }
    }
    const nested = join(assetRoot, 'nested'); mkdirSync(nested)
    const safePath = join(nested, 'safe.png'); writeFileSync(safePath, syntheticPNG())
    await readable(legacy('safe', { storagePath: safePath }).id)
  })

  it('keeps legacy list/detail and metadata CRUD compatible, without inventing hash fields', async () => {
    const row = legacy()
    const created = await assets.create(request(owner), { name: 'manual', type: 'image', metadata: { note: 'kept' }, isPublic: false })
    expect(created).toMatchObject({ userId: owner.id, revision: 0, metadata: { note: 'kept' } })
    const updated = await assets.update(request(owner), row.id, { name: 'renamed.png', isPublic: true })
    expect(updated).toMatchObject({ name: 'renamed.png', revision: 1, metadata: row.metadata, storagePath: row.storagePath })
    for (const projection of [await assets.one(request(owner), row.id), ...(await assets.list(request(owner)))]) {
      expect(projection.storagePath).toBeNull()
      expect(projection).not.toHaveProperty('sha256')
    }
    expect(await assets.one(request(owner), row.id)).toEqual(assetProjection(owner, updated))
    expect(await assets.one(request(stranger), row.id)).toMatchObject({ name: 'renamed.png', revision: 1, metadata: {}, userId: '' })
    await expect(assets.update(request(stranger), row.id, { name: 'stolen' })).rejects.toMatchObject({ status: 404 })
    await expect(assets.remove(request(stranger), row.id)).rejects.toMatchObject({ status: 404 })
    for (const input of [{ storagePath: '/forbidden' }, { sha256: '0'.repeat(64) }, { revision: 99 }]) {
      await expect(assets.update(request(owner), row.id, input)).rejects.toMatchObject({ status: 400 })
      await expect(assets.create(request(owner), { name: 'invalid', type: 'image', ...input })).rejects.toMatchObject({ status: 400 })
    }
    expect(await assets.remove(request(owner), created.id)).toEqual({ deleted: true })
    expect(db.asset.findUnique({ where: { id: created.id } })).toBeNull()
    expect(db.auditLog.findMany().map(row => row.action)).toEqual(['assets.create', 'assets.update', 'assets.delete'])
    expect(existsSync(row.storagePath!)).toBe(true)
    await readable(row.id, stranger)
  })

  it('imports a synthetic PNG with the new importer, persists hashes/revision and serves through old endpoints', async () => {
    const old = legacy()
    const sourcePath = join(root, 'source.png'); writeFileSync(sourcePath, syntheticPNG())
    const importer = new ImageAssetImporter(db, { root: assetRoot })
    const result = await importer.importImage({
      sourcePath, operationId: 'compat-import', userId: owner.id, metadata: { note: 'imported' },
    })
    const sha256 = createHash('sha256').update(syntheticPNG()).digest('hex')
    expect(result).toMatchObject({ existing: false, revision: 0, sha256, sizeBytes: syntheticPNG().length, width: 2, height: 1 })
    const stored = (await readable(result.assetId)).asset
    expect(stored.storagePath).toBe(result.storagePath)
    expect(stored.metadata).toEqual({ note: 'imported' })
    for (const view of [await assets.one(request(owner), result.assetId), (await assets.list(request(owner))).find(row => row.id === result.assetId)!]) {
      expect(view).toMatchObject({ sha256, revision: 0, width: 2, height: 1, sizeBytes: syntheticPNG().length, storagePath: null })
    }
    expect(await assets.one(request(owner), old.id)).not.toHaveProperty('sha256')
    await expect(ai.asset(stranger, result.assetId)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await assets.update(request(owner), result.assetId, { name: 'imported.png', isPublic: true })
    expect(await assets.one(request(stranger), result.assetId)).toMatchObject({
      sha256, revision: 1, width: 2, height: 1, storagePath: null, metadata: {}, userId: '',
    })
    await readable(result.assetId, stranger)
    expect(await importer.recover('compat-import', owner.id)).toMatchObject({
      assetId: result.assetId, sha256, existing: true, revision: 1,
    })
    await db.onModuleDestroy()
    db = new DatabaseService({ root: join(root, 'db') })
    ai = new AiService(db); assets = new AssetsController(db); files = new AssetController(ai)
    expect(await assets.one(request(owner), result.assetId)).toMatchObject({ sha256, revision: 1 })
    await readable(result.assetId)
    expect(db.execution.count()).toBe(0)
    expect(db.task.count()).toBe(0)
  })

  it('deduplicates legacy archive by executionId AND explicit metadata.sourceKey without transport/generation', async () => {
    const file: RemoteFile = { nodeId: '9', filename: 'output.png', subfolder: '', type: 'output' }
    const sourceKey = JSON.stringify(file)
    const service = db.aIService.create({ data: { id: 'comfy', kind: 'COMFYUI', name: 'unused', baseUrl: 'http://invalid.test' } })
    db.task.create({ data: { id: 'task', userId: owner.id, status: 'SUCCESS' } })
    const execution = db.execution.create({ data: {
      id: 'exec', taskId: 'task', userId: owner.id, serviceId: service.id, provider: 'COMFYUI', status: 'SUCCESS',
    } })
    // These decoys catch both ignored JSON predicates and missing execution scope.
    legacy('wrong-execution', { executionId: 'other-exec', metadata: { sourceKey } })
    legacy('wrong-key', { executionId: execution.id, metadata: { sourceKey: 'different' } })
    legacy('missing-metadata', { executionId: execution.id, metadata: null })
    const expected = legacy('matching', { taskId: 'task', executionId: execution.id, metadata: { provider: 'comfyui', sourceKey } })
    const before = JSON.stringify([db.asset.findMany(), db.execution.findMany(), db.task.findMany()])
    const archive = ai as unknown as ArchiveAccess
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await archive.archive({ ...execution, service }, file, new AbortController().signal))
        .toEqual({ id: expected.id, url: `/api/assets/${expected.id}/content` })
    }
    expect(JSON.stringify([db.asset.findMany(), db.execution.findMany(), db.task.findMany()])).toBe(before)
    expect(expected).not.toHaveProperty('sha256')
    await readable(expected.id)
  })
})
