import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, symlinkSync, truncateSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { DatabaseService, type Facade } from '../apps/server/src/database/database.service'
import {
  ImageAssetImporter, type ImageImportInput, type ImageImportOptions,
  type ImageImportReceipt,
} from '../apps/server/src/assets/image-import.service'
import { PNG_MAX_BYTES, validatePng } from '../apps/server/src/assets/png'

// Configurable exports allow spies on native ESM builtins. Unchanged operations
// still use the real filesystem, exclusively for generated temporary fixtures.
vi.mock('node:fs', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs')>(),
}))

// Every source in this suite is generated here, never a real user's image.
function crc32(bytes: Buffer): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}
function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length)
  const payload = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(payload))
  return Buffer.concat([length, payload, crc])
}
function png(color = 40): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8; ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.from([0, color, 70, 90, 255]))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const roots: string[] = []
const databases: DatabaseService[] = []
function tempRoot() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'acg-image-import-')))
  roots.push(root)
  return root
}
function openDb(root: string, faultInjection?: { failAfterReplace?: number; failJournalStatus?: 'PREPARED' | 'COMMITTED' | 'ROLLED_BACK' }) {
  const db = new DatabaseService({ root, faultInjection })
  databases.push(db)
  return db
}
const imports = (db: DatabaseService) => (db as unknown as { assetImport: Facade }).assetImport
function setup(options: ImageImportOptions = {}, faultInjection?: { failAfterReplace?: number }) {
  const root = tempRoot()
  const dbRoot = join(root, 'db')
  const assetRoot = join(root, 'assets')
  const db = openDb(dbRoot, faultInjection)
  const sourcePath = join(root, 'source.png')
  writeFileSync(sourcePath, png())
  const importer = new ImageAssetImporter(db, { ...options, root: assetRoot })
  const input: ImageImportInput = { sourcePath, operationId: 'op-1', userId: 'owner' }
  return { root, dbRoot, assetRoot, db, sourcePath, importer, input }
}
async function receipt(importer: ImageAssetImporter, operationId = 'op-1') {
  const row = await importer.readReceipt(operationId, 'owner')
  expect(row).not.toBeNull()
  return row!
}
function crash(): never { throw new Error('simulated crash') }

function failFileReadOnce(path: string, code: string) {
  const identity = lstatSync(path)
  const original = fs.readSync
  const failure = Object.assign(new Error('injected read failure'), { code })
  let failures = 0
  const spy = vi.spyOn(fs, 'readSync').mockImplementation((...args: Parameters<typeof fs.readSync>) => {
    const opened = fs.fstatSync(args[0])
    if (!failures && opened.dev === identity.dev && opened.ino === identity.ino) {
      failures++
      throw failure
    }
    return original(...args)
  })
  return { spy, failure, failures: () => failures }
}

function overrideDirectoryStat(path: string, fields: Partial<fs.Stats>) {
  const original = fs.lstatSync
  return vi.spyOn(fs, 'lstatSync').mockImplementation((...args: Parameters<typeof fs.lstatSync>) => {
    const stat = original(...args)
    if (args[0] !== path) return stat
    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, fields)
  })
}

/** Trace only nominated temporary directories by FD identity, not call number:
 * FileStore's own fsyncs must never accidentally receive the injected fault. */
function failDirectorySyncOnce(paths: string[], failurePath: string) {
  const original = fs.fsyncSync
  const synced: string[] = []
  let failed = false
  const spy = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    const opened = fs.fstatSync(fd)
    if (opened.isDirectory()) {
      const path = paths.find(candidate => {
        if (!existsSync(candidate)) return false
        const stat = lstatSync(candidate)
        return stat.dev === opened.dev && stat.ino === opened.ino
      })
      if (path) {
        synced.push(path)
        if (!failed && path === failurePath) {
          failed = true
          throw Object.assign(new Error('simulated directory fsync failure'), { code: 'EIO' })
        }
      }
    }
    original(fd)
  })
  return { spy, synced }
}

afterEach(async () => {
  // Restore before DB teardown even when assertions fail inside a fault test.
  vi.restoreAllMocks()
  for (const db of databases.splice(0)) await db.onModuleDestroy()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('ImageAssetImporter — local PNG receipt and crash recovery', () => {
  it('constructs without IO, archives a valid PNG privately, and persists only asset/receipt', async () => {
    const root = tempRoot()
    const db = openDb(join(root, 'db'))
    const assetRoot = join(root, 'not-created', 'assets')
    const importer = new ImageAssetImporter(db, { root: assetRoot })
    expect(existsSync(assetRoot)).toBe(false)
    const sourcePath = join(root, 'generated.png')
    writeFileSync(sourcePath, png())
    const beforeTask = db.task.findMany()
    const result = await importer.importImage({ sourcePath, operationId: '../../not-a-path', userId: 'owner' })
    expect(result).toMatchObject({ existing: false, mimeType: 'image/png', width: 1, height: 1, revision: 0 })
    expect(result.storagePath).not.toBe(sourcePath)
    expect(dirname(dirname(result.storagePath))).toBe(assetRoot)
    expect(result.storagePath.endsWith('/image.png')).toBe(true)
    expect(lstatSync(dirname(result.storagePath)).mode & 0o777).toBe(0o700)
    expect(lstatSync(result.storagePath).mode & 0o777).toBe(0o600)
    expect(readFileSync(result.storagePath)).toEqual(png())
    expect(db.asset.count()).toBe(1)
    expect(imports(db).count()).toBe(1)
    expect(db.task.findMany()).toEqual(beforeTask)
    expect(db.execution.count()).toBe(0)
    expect(JSON.parse(readFileSync(join(root, 'db', 'assetImport.json'), 'utf8'))[0].status).toBe('REGISTERED')
  })

  it('repeats with canonical metadata ordering and returns the original asset', async () => {
    const s = setup()
    const first = await s.importer.importImage({ ...s.input, metadata: { z: [1, false], a: 'v' } })
    const second = await s.importer.importImage({ ...s.input, metadata: { a: 'v', z: [1, false] }, sourceHash: first.sha256.toUpperCase() })
    expect(second).toEqual({ ...first, existing: true })
    expect(s.db.asset.count()).toBe(1)
    expect(readdirSync(s.assetRoot)).toHaveLength(1)
  })

  it('rejects duplicate content/metadata/task identity conflicts, without changing the receipt', async () => {
    const s = setup()
    const first = await s.importer.importImage(s.input)
    await expect(s.importer.importImage({ ...s.input, metadata: { note: 'different' } }))
      .rejects.toMatchObject({ code: 'IDENTITY_CONFLICT' })
    await expect(s.importer.importImage({ ...s.input, taskId: 'new-task' }))
      .rejects.toMatchObject({ code: 'IDENTITY_CONFLICT' })
    writeFileSync(s.sourcePath, png(200))
    await expect(s.importer.importImage(s.input)).rejects.toMatchObject({ code: 'CONTENT_CONFLICT' })
    expect((await receipt(s.importer)).assetId).toBe(first.assetId)
    expect(s.db.asset.count()).toBe(1)
  })

  it('does not leak another owner receipt through import, recover, or readReceipt', async () => {
    const s = setup()
    await s.importer.importImage(s.input)
    for (const request of [
      s.importer.importImage({ ...s.input, userId: 'intruder' }),
      s.importer.recover('op-1', 'intruder'),
      s.importer.readReceipt('op-1', 'intruder'),
    ]) await expect(request).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(s.importer.recover('unknown', 'intruder')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('serializes across instances and validates every queued request instead of sharing a flight result', async () => {
    let release!: () => void
    let entered!: () => void
    const paused = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { entered = resolve })
    const s = setup({ hooks: { afterPrepared: async () => { entered(); await paused } } })
    const other = new ImageAssetImporter(s.db, { root: s.assetRoot })
    const first = s.importer.importImage(s.input)
    await started
    const duplicate = other.importImage(s.input)
    const conflict = other.importImage({ ...s.input, metadata: { note: 'conflict' } })
    const outcomes = Promise.allSettled([first, duplicate, conflict])
    release()
    const results = await outcomes
    expect(results[0].status).toBe('fulfilled')
    expect(results[1]).toMatchObject({ status: 'fulfilled', value: { existing: true } })
    expect(results[2]).toMatchObject({ status: 'rejected', reason: { code: 'IDENTITY_CONFLICT' } })
    expect(s.db.asset.count()).toBe(1)
    expect(imports(s.db).count()).toBe(1)
  })

  it('different operations with the same hash create independent assets/directories', async () => {
    const s = setup()
    const [a, b] = await Promise.all([
      s.importer.importImage(s.input),
      s.importer.importImage({ ...s.input, operationId: 'op-2' }),
    ])
    expect(a.sha256).toBe(b.sha256)
    expect(a.assetId).not.toBe(b.assetId)
    expect(a.storagePath).not.toBe(b.storagePath)
    expect(s.db.asset.count()).toBe(2)
  })

  it('retains the source snapshot when the source is changed after PREPARED', async () => {
    let source = ''
    const s = setup({ hooks: { afterPrepared: () => { writeFileSync(source, png(180)) } } })
    source = s.sourcePath
    const result = await s.importer.importImage(s.input)
    expect(readFileSync(result.storagePath)).toEqual(png())
    expect(readFileSync(source)).toEqual(png(180))
  })

  it('persists PREPARED before writing a file and reports source-free INCOMPLETE', async () => {
    const s = setup({ hooks: { afterPrepared: crash } })
    await expect(s.importer.importImage(s.input)).rejects.toThrow('simulated crash')
    const r = await receipt(s.importer)
    expect(r.status).toBe('PREPARED')
    expect(existsSync(r.directory)).toBe(false)
    rmSync(s.sourcePath)
    await expect(s.importer.recover('op-1', 'owner')).rejects.toMatchObject({ code: 'INCOMPLETE' })
    await expect(s.importer.importImage(s.input)).rejects.toMatchObject({ code: 'SOURCE_MISSING' })
    expect(s.db.asset.count()).toBe(0)
  })

  it('recovers a complete temp without a source after restarting FileStore', async () => {
    const s = setup({ hooks: { afterTempWrite: crash } })
    await expect(s.importer.importImage(s.input)).rejects.toThrow('simulated crash')
    const r = await receipt(s.importer)
    expect(existsSync(r.tempPath)).toBe(true)
    expect(existsSync(r.storagePath)).toBe(false)
    rmSync(s.sourcePath)
    await s.db.onModuleDestroy()
    const reloaded = openDb(s.dbRoot)
    const importer = new ImageAssetImporter(reloaded, { root: s.assetRoot })
    const recovered = await importer.recover('op-1', 'owner')
    expect(recovered).toMatchObject({ assetId: r.assetId, existing: true })
    expect(readFileSync(recovered.storagePath)).toEqual(png())
    expect(reloaded.asset.count()).toBe(1)
    expect((await receipt(importer)).status).toBe('REGISTERED')
  })

  it('preserves a truncated temp, returns INCOMPLETE, and reimports via a new recorded temp', async () => {
    const s = setup({ hooks: { afterTempWrite: r => { truncateSync(r.tempPath, 12); crash() } } })
    await expect(s.importer.importImage(s.input)).rejects.toThrow('simulated crash')
    const r = await receipt(s.importer)
    const evidence = readFileSync(r.tempPath)
    const importer = new ImageAssetImporter(s.db, { root: s.assetRoot })
    await expect(importer.recover('op-1', 'owner')).rejects.toMatchObject({ code: 'INCOMPLETE' })
    expect(readFileSync(r.tempPath)).toEqual(evidence)
    const recovered = await importer.importImage(s.input)
    expect(recovered).toMatchObject({ assetId: r.assetId, existing: true })
    expect(readFileSync(r.tempPath)).toEqual(evidence)
    const after = await receipt(importer)
    expect(after.tempPath).not.toBe(r.tempPath)
    expect(after.abandonedTempPaths).toContain(r.tempPath)
    expect(readFileSync(recovered.storagePath)).toEqual(png())
  })

  it('recovers a committed file after a crash before FILE_COMMITTED was persisted', async () => {
    const s = setup({ hooks: { afterFileCommit: crash } })
    await expect(s.importer.importImage(s.input)).rejects.toThrow('simulated crash')
    const r = await receipt(s.importer)
    expect(r.status).toBe('PREPARED')
    expect(existsSync(r.storagePath)).toBe(true)
    rmSync(s.sourcePath)
    const importer = new ImageAssetImporter(s.db, { root: s.assetRoot })
    expect(await importer.recover('op-1', 'owner')).toMatchObject({ assetId: r.assetId, existing: true })
  })

  it('propagates UNKNOWN and FileStore operation ID after file commit/JSON failure, then recovers journal', async () => {
    const fault: { failAfterReplace?: number } = {}
    const s = setup({ hooks: { afterFileCommit: () => { fault.failAfterReplace = 1 } } }, fault)
    let failure: { code?: string; filestoreOperationId?: string; filestoreCode?: string } = {}
    try { await s.importer.importImage(s.input) }
    catch (error) { failure = error as typeof failure }
    expect(failure).toMatchObject({ code: 'UNKNOWN', filestoreCode: 'UNKNOWN_OUTCOME' })
    expect(failure.filestoreOperationId).toEqual(expect.any(String))
    const r = await receipt(s.importer)
    expect(existsSync(r.storagePath)).toBe(true)
    expect(s.db.asset.count()).toBe(0)
    expect(s.db.getOperationOutcome(failure.filestoreOperationId!)).toBe('PREPARED')
    // Do not try to rewrite a blocked store: preserve its explicit journal error.
    await expect(s.importer.recover('op-1', 'owner'))
      .rejects.toMatchObject({ code: 'UNKNOWN', filestoreOperationId: failure.filestoreOperationId })
    rmSync(s.sourcePath)
    await s.db.onModuleDestroy()
    const recoveredDb = openDb(s.dbRoot)
    expect(recoveredDb.getOperationOutcome(failure.filestoreOperationId!)).toBe('COMMITTED')
    const importer = new ImageAssetImporter(recoveredDb, { root: s.assetRoot })
    expect(await importer.recover('op-1', 'owner')).toMatchObject({ assetId: r.assetId, existing: true })
  })

  it('rolls back partial asset/receipt JSON registration together, then recovers exactly once', async () => {
    const fault: { failAfterReplace?: number } = {}
    const s = setup({ hooks: { beforeRegister: () => { fault.failAfterReplace = 1 } } }, fault)
    await expect(s.importer.importImage(s.input)).rejects.toMatchObject({
      code: 'FILESTORE_ERROR', filestoreCode: 'FILE_WRITE_FAILED',
      filestoreOperationId: expect.any(String),
    })
    const r = await receipt(s.importer)
    expect(r.status).toBe('FILE_COMMITTED')
    expect(existsSync(r.storagePath)).toBe(true)
    await s.db.onModuleDestroy()
    const recoveredDb = openDb(s.dbRoot)
    expect(recoveredDb.asset.count()).toBe(0)
    expect(imports(recoveredDb).findUnique({ where: { operationId: 'op-1' } }).status).toBe('FILE_COMMITTED')
    const importer = new ImageAssetImporter(recoveredDb, { root: s.assetRoot })
    await importer.recover('op-1', 'owner')
    await importer.recover('op-1', 'owner')
    expect(recoveredDb.asset.count()).toBe(1)
    expect((await receipt(importer)).status).toBe('REGISTERED')
  })

  it('returns the original asset after a lost response (afterRegister fault)', async () => {
    const s = setup({ hooks: { afterRegister: crash } })
    await expect(s.importer.importImage(s.input)).rejects.toThrow('simulated crash')
    const r = await receipt(s.importer)
    expect(r.status).toBe('REGISTERED')
    const importer = new ImageAssetImporter(s.db, { root: s.assetRoot })
    expect(await importer.importImage(s.input)).toMatchObject({ assetId: r.assetId, existing: true })
    rmSync(s.sourcePath)
    expect(await importer.recover('op-1', 'owner')).toMatchObject({ assetId: r.assetId, existing: true })
    expect(s.db.asset.count()).toBe(1)
  })

  it('does not report an in-memory REGISTERED snapshot as success when its journal outcome is UNKNOWN', async () => {
    const fault: { failAfterReplace?: number } = {}
    const s = setup({ hooks: { beforeRegister: () => { fault.failAfterReplace = 2 } } }, fault)
    await expect(s.importer.importImage(s.input)).rejects.toMatchObject({
      code: 'UNKNOWN', filestoreOperationId: expect.any(String),
    })
    expect((await receipt(s.importer)).status).toBe('REGISTERED')
    const r = await receipt(s.importer)
    const before = readFileSync(join(s.dbRoot, 'assetImport.json'))
    const faultRead = failFileReadOnce(r.storagePath, 'EIO')
    await expect(s.importer.recover('op-1', 'owner')).rejects.toMatchObject({ code: 'UNKNOWN' })
    expect(faultRead.failures()).toBe(0)
    expect(readFileSync(join(s.dbRoot, 'assetImport.json'))).toEqual(before)
    expect((await receipt(s.importer)).status).toBe('REGISTERED')
    faultRead.spy.mockRestore()
    await s.db.onModuleDestroy()
    const reloaded = openDb(s.dbRoot)
    const importer = new ImageAssetImporter(reloaded, { root: s.assetRoot })
    expect(await importer.recover('op-1', 'owner')).toMatchObject({ existing: true })
    expect(reloaded.asset.count()).toBe(1)
  })

  it.each(['missing', 'hash', 'crc', 'symlink'] as const)('REGISTERED %s file becomes INTEGRITY_ERROR, without rebuilding or overwriting', async kind => {
    const s = setup()
    const result = await s.importer.importImage(s.input)
    if (kind === 'missing') rmSync(result.storagePath)
    if (kind === 'hash') writeFileSync(result.storagePath, png(160))
    if (kind === 'crc') {
      const corrupted = png()
      corrupted[29] ^= 1
      writeFileSync(result.storagePath, corrupted)
    }
    if (kind === 'symlink') {
      rmSync(result.storagePath)
      symlinkSync(s.sourcePath, result.storagePath)
    }
    const evidence = kind === 'hash' || kind === 'crc' ? readFileSync(result.storagePath) : undefined
    await expect(s.importer.recover('op-1', 'owner')).rejects.toMatchObject({ code: 'INTEGRITY_ERROR' })
    expect((await receipt(s.importer)).status).toBe('INTEGRITY_ERROR')
    await expect(s.importer.importImage(s.input)).rejects.toMatchObject({ code: 'INTEGRITY_ERROR' })
    expect(s.db.asset.count()).toBe(1)
    if (kind === 'missing') expect(existsSync(result.storagePath)).toBe(false)
    if (kind === 'hash' || kind === 'crc') expect(readFileSync(result.storagePath)).toEqual(evidence)
    if (kind === 'symlink') expect(lstatSync(result.storagePath).isSymbolicLink()).toBe(true)
  })

  it.each(
    (['PREPARED', 'FILE_COMMITTED', 'REGISTERED'] as const).flatMap(status =>
      ['EIO', 'ESTALE', 'EINTR'].map(code => ({ status, code }))),
  )('$status archive $code leaves receipt/evidence untouched and next recover registers exactly once', async ({ status, code }) => {
    const s = setup({ hooks: status === 'PREPARED' ? { afterFileCommit: crash } :
      status === 'FILE_COMMITTED' ? { beforeRegister: crash } : {} })
    if (status === 'REGISTERED') await s.importer.importImage(s.input)
    else await expect(s.importer.importImage(s.input)).rejects.toThrow('simulated crash')
    const r = await receipt(s.importer)
    expect(r.status).toBe(status)
    const importer = new ImageAssetImporter(s.db, { root: s.assetRoot })
    const before = readFileSync(join(s.dbRoot, 'assetImport.json'))
    const evidence = readFileSync(r.storagePath)
    const identity = lstatSync(r.storagePath)
    const assetCount = s.db.asset.count()
    rmSync(s.sourcePath)
    const injected = failFileReadOnce(r.storagePath, code)
    await expect(importer.recover('op-1', 'owner')).rejects.toMatchObject({
      code: 'RETRYABLE_READ_ERROR', retryable: true, ioCode: code,
      ioOperation: 'read', cause: injected.failure,
    })
    expect(injected.failures()).toBe(1)
    expect(await receipt(importer)).toEqual(r)
    expect(readFileSync(join(s.dbRoot, 'assetImport.json'))).toEqual(before)
    expect(readFileSync(r.storagePath)).toEqual(evidence)
    expect(lstatSync(r.storagePath).ino).toBe(identity.ino)
    expect(s.db.asset.count()).toBe(assetCount)
    const result = await importer.recover('op-1', 'owner')
    expect(result).toMatchObject({ assetId: r.assetId, storagePath: r.storagePath, sha256: r.sha256, existing: true })
    expect((await receipt(importer)).status).toBe('REGISTERED')
    expect(await importer.recover('op-1', 'owner')).toEqual(result)
    expect(s.db.asset.count()).toBe(1)
    expect(readFileSync(r.storagePath)).toEqual(evidence)
    expect(lstatSync(r.storagePath).ino).toBe(identity.ino)
  })

  it.each(['EIO', 'ESTALE', 'EINTR'])('complete temp %s is not abandoned on import and remains recoverable', async code => {
    const s = setup({ hooks: { afterTempWrite: crash } })
    await expect(s.importer.importImage(s.input)).rejects.toThrow('simulated crash')
    const r = await receipt(s.importer)
    const importer = new ImageAssetImporter(s.db, { root: s.assetRoot })
    const before = readFileSync(join(s.dbRoot, 'assetImport.json'))
    const evidence = readFileSync(r.tempPath)
    failFileReadOnce(r.tempPath, code)
    await expect(importer.importImage(s.input)).rejects.toMatchObject({
      code: 'RETRYABLE_READ_ERROR', retryable: true, ioCode: code,
    })
    expect(await receipt(importer)).toEqual(r)
    expect(readFileSync(join(s.dbRoot, 'assetImport.json'))).toEqual(before)
    expect(readFileSync(r.tempPath)).toEqual(evidence)
    expect(readdirSync(r.directory)).toEqual([r.tempPath.split('/').at(-1)])
    expect(s.db.asset.count()).toBe(0)
    expect(await importer.recover('op-1', 'owner')).toMatchObject({ assetId: r.assetId })
    expect(s.db.asset.count()).toBe(1)
  })

  it.each(['EACCES', 'EPERM', 'ENOENT'])('archive read %s is not classified as transient', async code => {
    const s = setup()
    const result = await s.importer.importImage(s.input)
    failFileReadOnce(result.storagePath, code)
    await expect(s.importer.recover('op-1', 'owner')).rejects.toMatchObject({ code: 'INTEGRITY_ERROR' })
    const r = await receipt(s.importer)
    expect(r.status).toBe('INTEGRITY_ERROR')
    expect(r.integrityReason).toBe(code)
    expect(readFileSync(result.storagePath)).toEqual(png())
    expect(s.db.asset.count()).toBe(1)
  })

  it('does not classify an arbitrary error with an EIO message as a transient read fault', async () => {
    const s = setup()
    await s.importer.importImage(s.input)
    vi.spyOn(fs, 'readSync').mockImplementationOnce(() => { throw new Error('EIO') })
    await expect(s.importer.recover('op-1', 'owner')).rejects.toMatchObject({ code: 'INTEGRITY_ERROR' })
    expect((await receipt(s.importer)).integrityReason).toBe('INVALID_ARCHIVE')
  })

  it.each([
    { operation: 'lstat', hit: 1 }, { operation: 'lstat', hit: 2 },
    { operation: 'lstat', hit: 3 }, { operation: 'lstat', hit: 4 },
    { operation: 'open', hit: 1 },
    { operation: 'fstat', hit: 1 }, { operation: 'fstat', hit: 2 },
  ])('archive $operation call $hit failure preserves receipt and can recover', async ({ operation, hit }) => {
    const s = setup()
    const result = await s.importer.importImage(s.input)
    const r = await receipt(s.importer)
    const before = readFileSync(join(s.dbRoot, 'assetImport.json'))
    const identity = lstatSync(result.storagePath)
    const failure = Object.assign(new Error('injected filesystem read-side failure'), { code: 'ESTALE' })
    let failures = 0
    let calls = 0
    const originalLstat = fs.lstatSync
    const originalOpen = fs.openSync
    const originalFstat = fs.fstatSync
    if (operation === 'lstat') vi.spyOn(fs, 'lstatSync').mockImplementation((...args: Parameters<typeof fs.lstatSync>) => {
      if (args[0] === result.storagePath && ++calls === hit) { failures++; throw failure }
      return originalLstat(...args)
    })
    if (operation === 'open') vi.spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      if (args[0] === result.storagePath && ++calls === hit) { failures++; throw failure }
      return originalOpen(...args)
    })
    if (operation === 'fstat') vi.spyOn(fs, 'fstatSync').mockImplementation((...args: Parameters<typeof fs.fstatSync>) => {
      const stat = originalFstat(...args)
      if (stat.dev === identity.dev && stat.ino === identity.ino && ++calls === hit) { failures++; throw failure }
      return stat
    })
    await expect(s.importer.recover('op-1', 'owner')).rejects.toMatchObject({
      code: 'RETRYABLE_READ_ERROR', retryable: true, ioCode: 'ESTALE', ioOperation: operation, cause: failure,
    })
    expect(failures).toBe(1)
    expect(await receipt(s.importer)).toEqual(r)
    expect(readFileSync(join(s.dbRoot, 'assetImport.json'))).toEqual(before)
    expect(readFileSync(result.storagePath)).toEqual(png())
    expect(await s.importer.recover('op-1', 'owner')).toEqual({ ...result, existing: true })
    expect(s.db.asset.count()).toBe(1)
  })

  it.each(['EIO', 'ESTALE', 'EINTR'])('rename followed by %s read failure retains PREPARED and recovers without source', async code => {
    const s = setup()
    let before: Buffer | undefined
    let recorded: ImageImportReceipt | undefined
    const originalRename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((...args: Parameters<typeof fs.renameSync>) => {
      originalRename(...args)
      if (String(args[1]).endsWith('/image.png')) {
        before = readFileSync(join(s.dbRoot, 'assetImport.json'))
        recorded = imports(s.db).findUnique({ where: { operationId: 'op-1' } })
        failFileReadOnce(String(args[1]), code)
      }
    })
    await expect(s.importer.importImage(s.input)).rejects.toMatchObject({
      code: 'RETRYABLE_READ_ERROR', retryable: true, ioCode: code,
    })
    const r = await receipt(s.importer)
    expect(r).toEqual(recorded)
    expect(r.status).toBe('PREPARED')
    expect(readFileSync(join(s.dbRoot, 'assetImport.json'))).toEqual(before)
    expect(readFileSync(r.storagePath)).toEqual(png())
    expect(existsSync(r.tempPath)).toBe(false)
    expect(s.db.asset.count()).toBe(0)
    rmSync(s.sourcePath)
    expect(await s.importer.recover('op-1', 'owner')).toMatchObject({ assetId: r.assetId, existing: true })
    expect(s.db.asset.count()).toBe(1)
  })

  it.each([false, true])('archive close failure (prior read failure: %s) cannot mark content corrupt', async readFails => {
    const s = setup()
    const result = await s.importer.importImage(s.input)
    const r = await receipt(s.importer)
    const before = readFileSync(join(s.dbRoot, 'assetImport.json'))
    const identity = lstatSync(result.storagePath)
    const injected = readFails ? failFileReadOnce(result.storagePath, 'EIO') : undefined
    const cleanupError = Object.assign(new Error('injected close failure'), { code: 'EINTR' })
    const originalClose = fs.closeSync
    let failed = false
    vi.spyOn(fs, 'closeSync').mockImplementation(fd => {
      const stat = fs.fstatSync(fd)
      originalClose(fd) // Real FD is released even though close reports an error.
      if (!failed && stat.dev === identity.dev && stat.ino === identity.ino) {
        failed = true
        throw cleanupError
      }
    })
    await expect(s.importer.recover('op-1', 'owner')).rejects.toMatchObject(readFails ? {
      code: 'RETRYABLE_READ_ERROR', retryable: true, cause: injected!.failure, cleanupError,
    } : { code: 'ARCHIVE_CLOSE_ERROR', cause: cleanupError })
    expect(await receipt(s.importer)).toEqual(r)
    expect(readFileSync(join(s.dbRoot, 'assetImport.json'))).toEqual(before)
    expect(readFileSync(result.storagePath)).toEqual(png())
    expect(await s.importer.recover('op-1', 'owner')).toEqual({ ...result, existing: true })
    expect(s.db.asset.count()).toBe(1)
  })

  it('REGISTERED missing asset marks integrity error and does not recreate it', async () => {
    const s = setup()
    const result = await s.importer.importImage(s.input)
    s.db.asset.delete({ where: { id: result.assetId } })
    await expect(s.importer.recover('op-1', 'owner')).rejects.toMatchObject({ code: 'INTEGRITY_ERROR' })
    expect(s.db.asset.count()).toBe(0)
    expect(readFileSync(result.storagePath)).toEqual(png())
  })

  it('REGISTERED missing archive root is not recreated during recover', async () => {
    const s = setup()
    await s.importer.importImage(s.input)
    rmSync(s.assetRoot, { recursive: true })
    await expect(s.importer.recover('op-1', 'owner')).rejects.toMatchObject({ code: 'INTEGRITY_ERROR' })
    expect(existsSync(s.assetRoot)).toBe(false)
    expect((await receipt(s.importer)).status).toBe('INTEGRITY_ERROR')
  })

  it('checks owner/task/execution identity and never changes their business state', async () => {
    const s = setup()
    s.db.task.create({ data: { id: 't1', userId: 'owner', status: 'RUNNING' } })
    s.db.task.create({ data: { id: 't2', userId: 'other' } })
    s.db.execution.create({ data: { id: 'e1', taskId: 't1', userId: 'owner', status: 'RUNNING' } })
    s.db.execution.create({ data: { id: 'e2', taskId: 't2', userId: 'owner' } })
    const before = JSON.stringify([s.db.task.findMany(), s.db.execution.findMany()])
    for (const extra of [
      { taskId: 'missing' }, { taskId: 't2' }, { executionId: 'missing' },
      { taskId: 't2', executionId: 'e1' }, { executionId: 'e2' },
    ]) await expect(s.importer.importImage({ ...s.input, ...extra })).rejects.toMatchObject({ code: 'OWNER_CONFLICT' })
    expect(imports(s.db).count()).toBe(0)
    await s.importer.importImage({ ...s.input, taskId: 't1', executionId: 'e1' })
    await expect(s.importer.importImage({ ...s.input, taskId: 't1' })).rejects.toMatchObject({ code: 'IDENTITY_CONFLICT' })
    expect(JSON.stringify([s.db.task.findMany(), s.db.execution.findMany()])).toBe(before)
    s.db.task.update({ where: { id: 't1' }, data: { userId: 'other' } })
    await expect(s.importer.recover('op-1', 'owner')).rejects.toMatchObject({ code: 'OWNER_CONFLICT' })
  })

  it('rechecks task ownership in the callback transaction before registering an asset', async () => {
    const s = setup({ hooks: { beforeRegister: () => {
      s.db.task.update({ where: { id: 't1' }, data: { userId: 'other' } })
    } } })
    const db = s.db
    db.task.create({ data: { id: 't1', userId: 'owner' } })
    await expect(s.importer.importImage({ ...s.input, taskId: 't1' })).rejects.toMatchObject({ code: 'OWNER_CONFLICT' })
    expect(db.asset.count()).toBe(0)
    expect((await receipt(s.importer)).status).toBe('FILE_COMMITTED')
  })

  it('rejects malformed PNG, oversized files, nonregular source, and leaf symlinks before PREPARED', async () => {
    const s = setup()
    writeFileSync(s.sourcePath, Buffer.from('not png'))
    await expect(s.importer.importImage(s.input)).rejects.toThrow()
    writeFileSync(s.sourcePath, Buffer.alloc(PNG_MAX_BYTES + 1))
    await expect(s.importer.importImage(s.input)).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' })
    rmSync(s.sourcePath)
    mkdirSync(s.sourcePath)
    await expect(s.importer.importImage(s.input)).rejects.toMatchObject({ code: 'INVALID_FILE' })
    rmSync(s.sourcePath, { recursive: true })
    const target = join(s.root, 'generated-target.png')
    writeFileSync(target, png())
    symlinkSync(target, s.sourcePath)
    await expect(s.importer.importImage(s.input)).rejects.toMatchObject({ code: 'INVALID_FILE' })
    expect(imports(s.db).count()).toBe(0)
    expect(existsSync(s.assetRoot)).toBe(false)
  })

  it('checks optional sourceHash format and value without creating a receipt', async () => {
    const s = setup()
    await expect(s.importer.importImage({ ...s.input, sourceHash: 'bad' })).rejects.toMatchObject({ code: 'INVALID_SOURCE_HASH' })
    await expect(s.importer.importImage({ ...s.input, sourceHash: '0'.repeat(64) })).rejects.toMatchObject({ code: 'SOURCE_HASH_MISMATCH' })
    expect(imports(s.db).count()).toBe(0)
    const digest = createHash('sha256').update(png()).digest('hex')
    expect(validatePng(png()).sha256).toBe(digest)
    expect(await s.importer.importImage({ ...s.input, sourceHash: digest })).toMatchObject({ sha256: digest })
  })

  it('rejects an asset-root leaf symlink and a symlinked receipt directory', async () => {
    const s = setup()
    const other = join(s.root, 'other'); mkdirSync(other)
    symlinkSync(other, s.assetRoot)
    await expect(s.importer.importImage(s.input)).rejects.toMatchObject({ code: 'UNSAFE_PATH' })
    expect(imports(s.db).count()).toBe(0)
    rmSync(s.assetRoot)
    const result = await s.importer.importImage(s.input)
    const directory = dirname(result.storagePath)
    rmSync(directory, { recursive: true })
    symlinkSync(other, directory)
    await expect(s.importer.recover('op-1', 'owner')).rejects.toMatchObject({ code: 'UNSAFE_PATH' })
    expect(readdirSync(other)).toEqual([])
  })

  it('copies metadata synchronously, bounds it, rejects unsafe JSON and reserved fields, and copies readReceipt', async () => {
    const s = setup()
    const cycle: Record<string, unknown> = {}; cycle.child = cycle
    const accessor = Object.defineProperty({}, 'getter', { enumerable: true, get: () => { throw new Error('must not execute') } })
    for (const metadata of [
      { bad: undefined }, { bad: NaN }, { bad: 1n }, { bad: () => 1 },
      { bad: new Date() }, cycle, accessor, { userId: 'override' },
      { storagePath: '/tmp/unsafe' }, { bad: Symbol('unsafe') },
      { note: 'x'.repeat(64 * 1024) }, { array: new Array(3) },
    ]) await expect(s.importer.importImage({ ...s.input, metadata })).rejects.toMatchObject({ code: 'INVALID_METADATA' })
    const metadata = { nested: { note: 'before' } }
    const flight = s.importer.importImage({ ...s.input, metadata })
    metadata.nested.note = 'after'
    await flight
    const r = await receipt(s.importer)
    expect(r.metadata).toEqual({ nested: { note: 'before' } })
    r.metadata.changed = true
    expect((await receipt(s.importer)).metadata).toEqual({ nested: { note: 'before' } })
    expect(s.db.asset.findMany()[0].metadata).toEqual({ nested: { note: 'before' } })
  })

  it('does not overwrite an existing mismatched final during PREPARED recovery', async () => {
    const s = setup({ hooks: { afterTempWrite: r => {
      writeFileSync(r.storagePath, png(130), { flag: 'wx', mode: 0o600 })
      crash()
    } } })
    await expect(s.importer.importImage(s.input)).rejects.toThrow('simulated crash')
    const r: ImageImportReceipt = await receipt(s.importer)
    const importer = new ImageAssetImporter(s.db, { root: s.assetRoot })
    await expect(importer.recover('op-1', 'owner')).rejects.toMatchObject({ code: 'INTEGRITY_ERROR' })
    expect(readFileSync(r.storagePath)).toEqual(png(130))
    expect(readFileSync(r.tempPath)).toEqual(png())
    expect(s.db.asset.count()).toBe(0)
  })

  it.each([0o020, 0o002])('rejects root write permission bit %s before creating a receipt', async writeBit => {
    const s = setup()
    mkdirSync(s.assetRoot, { mode: 0o700 })
    const stat = lstatSync(s.assetRoot)
    const spy = overrideDirectoryStat(s.assetRoot, { mode: stat.mode | writeBit })
    await expect(s.importer.importImage(s.input)).rejects.toMatchObject({ code: 'UNSAFE_PATH' })
    expect(spy).toHaveBeenCalled()
    expect(imports(s.db).count()).toBe(0)
    expect(s.db.asset.count()).toBe(0)
    expect(readdirSync(s.assetRoot)).toEqual([])
    spy.mockRestore()
    expect(await s.importer.importImage(s.input)).toMatchObject({ existing: false })
  })

  it('rejects a writable nonsticky ancestor before receipt persistence', async () => {
    const s = setup()
    mkdirSync(s.assetRoot, { mode: 0o700 })
    const stat = lstatSync(s.root)
    const spy = overrideDirectoryStat(s.root, { mode: (stat.mode | 0o022) & ~0o1000 })
    await expect(s.importer.importImage(s.input)).rejects.toMatchObject({ code: 'UNSAFE_PATH' })
    expect(imports(s.db).count()).toBe(0)
    expect(s.db.asset.count()).toBe(0)
    expect(readdirSync(s.assetRoot)).toEqual([])
    spy.mockRestore()
    expect(await s.importer.importImage(s.input)).toMatchObject({ existing: false })
  })

  it('rejects a receipt directory owned by another uid without altering its registered evidence', async () => {
    const s = setup()
    const result = await s.importer.importImage(s.input)
    const directory = dirname(result.storagePath)
    const stat = lstatSync(directory)
    const spy = overrideDirectoryStat(directory, { uid: stat.uid + 1 })
    await expect(s.importer.recover('op-1', 'owner')).rejects.toMatchObject({ code: 'UNSAFE_PATH' })
    expect((await receipt(s.importer)).status).toBe('REGISTERED')
    expect(readFileSync(result.storagePath)).toEqual(png())
    expect(s.db.asset.count()).toBe(1)
    spy.mockRestore()
    expect(await s.importer.recover('op-1', 'owner')).toEqual({ ...result, existing: true })
  })

  it('resyncs an existing root on retry after mkdir succeeded but root fsync failed', async () => {
    const s = setup()
    const { spy, synced } = failDirectorySyncOnce([s.assetRoot, s.root], s.assetRoot)
    await expect(s.importer.importImage(s.input)).rejects.toMatchObject({ code: 'EIO' })
    expect(existsSync(s.assetRoot)).toBe(true)
    expect(readdirSync(s.assetRoot)).toEqual([])
    expect(imports(s.db).count()).toBe(0)
    expect(s.db.asset.count()).toBe(0)
    expect(s.db.ready).toBe(true)
    expect(synced).toEqual([s.assetRoot])
    const checkpoint = synced.length
    const result = await s.importer.importImage(s.input)
    expect(synced.slice(checkpoint, checkpoint + 2)).toEqual([s.assetRoot, s.root])
    expect(result).toMatchObject({ existing: false })
    expect((await receipt(s.importer)).status).toBe('REGISTERED')
    expect(s.db.asset.count()).toBe(1)
    spy.mockRestore()
  })

  it('resyncs recursively created root ancestors after a parent fsync fails', async () => {
    const s = setup()
    const parent = join(s.root, 'new-parent')
    const nested = join(parent, 'new-child')
    const assetRoot = join(nested, 'assets')
    const importer = new ImageAssetImporter(s.db, { root: assetRoot })
    const paths = [assetRoot, nested, parent, s.root]
    const { spy, synced } = failDirectorySyncOnce(paths, parent)
    await expect(importer.importImage(s.input)).rejects.toMatchObject({ code: 'EIO' })
    for (const path of paths) expect(existsSync(path)).toBe(true)
    expect(imports(s.db).count()).toBe(0)
    expect(s.db.asset.count()).toBe(0)
    expect(synced).toEqual([assetRoot, nested, parent])
    const checkpoint = synced.length
    const result = await importer.importImage(s.input)
    expect(synced.slice(checkpoint, checkpoint + paths.length)).toEqual(paths)
    expect(result).toMatchObject({ existing: false })
    expect((await receipt(importer)).status).toBe('REGISTERED')
    expect(s.db.asset.count()).toBe(1)
    spy.mockRestore()
  })

  it('resyncs the root after receipt mkdir succeeded but its parent sync failed', async () => {
    let recorded: ImageImportReceipt | undefined
    const synced: string[] = []
    let beforeTempWritten = 0
    const s = setup({ hooks: {
      afterPrepared: row => { recorded = row },
      afterTempWrite: () => { beforeTempWritten = synced.length },
    } })
    const original = fs.fsyncSync
    let failed = false
    const spy = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      const stat = fs.fstatSync(fd)
      if (recorded && stat.isDirectory()) {
        const root = lstatSync(s.assetRoot)
        if (root.dev === stat.dev && root.ino === stat.ino) {
          synced.push(s.assetRoot)
          if (!failed && existsSync(recorded.directory)) {
            failed = true
            throw Object.assign(new Error('simulated receipt parent fsync failure'), { code: 'EIO' })
          }
        }
      }
      original(fd)
    })
    await expect(s.importer.importImage(s.input)).rejects.toMatchObject({ code: 'EIO' })
    const r = await receipt(s.importer)
    expect(r.status).toBe('PREPARED')
    expect(existsSync(r.directory)).toBe(true)
    expect(readdirSync(r.directory)).toEqual([])
    expect(s.db.asset.count()).toBe(0)
    const checkpoint = synced.length
    const result = await s.importer.importImage(s.input)
    // One root sync in ensureRoot and another for the already existing receipt
    // directory, before later file-commit checks can introduce extra syncs.
    expect(beforeTempWritten - checkpoint).toBe(2)
    expect(result).toMatchObject({ assetId: r.assetId, existing: true })
    expect((await receipt(s.importer)).status).toBe('REGISTERED')
    spy.mockRestore()
  })

  it('propagates root mkdir failure without persisting a receipt and retries cleanly', async () => {
    const s = setup()
    const original = fs.mkdirSync
    const spy = vi.spyOn(fs, 'mkdirSync').mockImplementation((...args: Parameters<typeof fs.mkdirSync>) => {
      if (args[0] === s.assetRoot) {
        throw Object.assign(new Error('simulated root mkdir failure'), { code: 'EACCES' })
      }
      return original(...args)
    })
    await expect(s.importer.importImage(s.input)).rejects.toMatchObject({ code: 'EACCES' })
    expect(imports(s.db).count()).toBe(0)
    expect(s.db.asset.count()).toBe(0)
    expect(existsSync(s.assetRoot)).toBe(false)
    spy.mockRestore()
    expect(await s.importer.importImage(s.input)).toMatchObject({ existing: false })
  })

  it('propagates root lstat IO failure rather than treating it as a missing root', async () => {
    const s = setup()
    mkdirSync(s.assetRoot, { mode: 0o700 })
    const original = fs.lstatSync
    const spy = vi.spyOn(fs, 'lstatSync').mockImplementation((...args: Parameters<typeof fs.lstatSync>) => {
      if (args[0] === s.assetRoot) {
        throw Object.assign(new Error('simulated root lstat failure'), { code: 'EIO' })
      }
      return original(...args)
    })
    await expect(s.importer.importImage(s.input)).rejects.toMatchObject({ code: 'EIO' })
    expect(imports(s.db).count()).toBe(0)
    expect(s.db.asset.count()).toBe(0)
    expect(readdirSync(s.assetRoot)).toEqual([])
    spy.mockRestore()
    expect(await s.importer.importImage(s.input)).toMatchObject({ existing: false })
  })

  it.each([
    { label: 'truncated source', code: 'PNG_TRUNCATED', bytes: () => png().subarray(0, -2) },
    { label: 'valid CRC with invalid zlib', code: 'PNG_DECODE', bytes: () => {
      const valid = png()
      return Buffer.concat([
        valid.subarray(0, 33),
        chunk('IDAT', Buffer.from([0, 0, 0, 0])),
        chunk('IEND', Buffer.alloc(0)),
      ])
    } },
    { label: 'oversized dimensions', code: 'PNG_DIMENSIONS', bytes: () => {
      const valid = png()
      const header = Buffer.from(valid.subarray(16, 29))
      header.writeUInt32BE(1025, 0)
      return Buffer.concat([valid.subarray(0, 8), chunk('IHDR', header), valid.subarray(33)])
    } },
    { label: 'oversized pixel count', code: 'PNG_DIMENSIONS', bytes: () => {
      const valid = png()
      const header = Buffer.from(valid.subarray(16, 29))
      header.writeUInt32BE(1024, 0); header.writeUInt32BE(769, 4)
      return Buffer.concat([valid.subarray(0, 8), chunk('IHDR', header), valid.subarray(33)])
    } },
  ])('rejects $label before root creation or receipt persistence', async ({ code, bytes }) => {
    const s = setup()
    writeFileSync(s.sourcePath, bytes())
    await expect(s.importer.importImage(s.input)).rejects.toMatchObject({ name: 'PngValidationError', code })
    expect(imports(s.db).count()).toBe(0)
    expect(s.db.asset.count()).toBe(0)
    expect(existsSync(s.assetRoot)).toBe(false)
    expect(existsSync(join(s.dbRoot, 'assetImport.json'))).toBe(false)
  })
})
