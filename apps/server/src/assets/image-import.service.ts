import { Inject, Injectable, Optional } from '@nestjs/common'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readSync, realpathSync, renameSync, writeSync, type Stats,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseService, type Facade } from '../database/database.service'
import { PNG_MAX_BYTES, validatePng } from './png'

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
interface Png {
  mimeType: 'image/png'
  sizeBytes: number
  width: number
  height: number
  sha256: string
  pixelSha256: string
}
export type ImageImportState = 'PREPARED' | 'FILE_COMMITTED' | 'REGISTERED' | 'INTEGRITY_ERROR'
export interface ImageImportReceipt extends Png {
  id: string
  operationId: string
  userId: string
  taskId: string | null
  executionId: string | null
  assetId: string
  rootPath: string
  directory: string
  storagePath: string
  tempPath: string
  abandonedTempPaths: string[]
  metadata: { [key: string]: Json }
  metadataDigest: string
  status: ImageImportState
  assetRevision: number
  createdAt: string
  updatedAt: string
  integrityReason?: string
}
export interface ImageImportInput {
  sourcePath: string
  operationId: string
  userId: string
  taskId?: string
  executionId?: string
  sourceHash?: string
  metadata?: unknown
}
export interface ImageImportResult {
  assetId: string
  storagePath: string
  mimeType: 'image/png'
  sizeBytes: number
  width: number
  height: number
  sha256: string
  revision: number
  existing: boolean
}
interface ImportDatabase {
  ready?: boolean
  lastError?: { code: string; message: string; operationId?: string }
  assetImport: Facade
  asset: Facade
  task: Facade
  execution: Facade
  $transaction<T>(fn: (tx: ImportDatabase) => Promise<T> | T): Promise<T>
}
export type ImageImportHookPoint =
  'afterPrepared' | 'afterTempWrite' | 'afterFileCommit' | 'beforeRegister' | 'afterRegister'
export interface ImageImportOptions {
  root?: string
  /** In-process fault injection for isolated tests; never exposed over HTTP. */
  hooks?: Partial<Record<ImageImportHookPoint,
    (receipt: Readonly<ImageImportReceipt>) => void | Promise<void>>>
}
export const IMAGE_IMPORT_OPTIONS = Symbol('IMAGE_IMPORT_OPTIONS')
export class ImageImportError extends Error {
  readonly name = 'ImageImportError'
  constructor(
    public readonly code: string,
    message: string,
    public readonly filestoreOperationId?: string,
    public readonly filestoreCode?: string,
    options?: ErrorOptions,
  ) { super(message, options) }
}

export class ImageImportReadError extends ImageImportError {
  readonly retryable = true
  cleanupError?: unknown
  constructor(
    public readonly ioCode: string,
    public readonly ioOperation: string,
    cause: Error,
  ) {
    super('RETRYABLE_READ_ERROR',
      `归档读取暂时失败（${ioOperation}: ${ioCode}）；保留回执和文件证据，可使用同 operationId 再次 recover`,
      undefined, undefined, { cause })
  }
}

class ImageImportCloseError extends ImageImportError {
  constructor(cause: unknown) {
    super('ARCHIVE_CLOSE_ERROR', '归档读取 FD 关闭失败；保留回执和文件证据，未判定为内容损坏',
      undefined, undefined, { cause })
  }
}

/** Classify only errors escaping actual read-side filesystem calls, never
 * PNG decoding, identity checks, writes/fsync, hooks, or FileStore commits.
 * Node normally handles EINTR internally; if it escapes, leave retry to caller. */
function archiveRead<T>(operation: string, action: () => T): T {
  try { return action() }
  catch (error) {
    if (error instanceof Error && !(error instanceof ImageImportError) &&
        ['EIO', 'ESTALE', 'EINTR'].includes(errno(error) ?? '')) {
      throw new ImageImportReadError(errno(error)!, operation, error)
    }
    throw error
  }
}

const queues = new WeakMap<object, Map<string, Promise<void>>>()
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const RESERVED = new Set([
  '__proto__', 'constructor', 'prototype', 'id', 'assetId', 'operationId', 'userId',
  'taskId', 'executionId', 'storagePath', 'tempPath', 'rootPath', 'directory',
  'mimeType', 'sizeBytes', 'width', 'height', 'sha256', 'pixelSha256',
  'revision', 'assetRevision', 'status', 'metadataDigest', 'createdAt', 'updatedAt',
  'isPublic', 'type', 'name', 'integrityReason', 'abandonedTempPaths',
])
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const errno = (error: unknown) => (error as { code?: string })?.code
function fail(code: string, message: string): never { throw new ImageImportError(code, message) }
function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 ||
      Array.from(value).some(character => character.charCodeAt(0) < 32)) {
    fail('INVALID_INPUT', `${field} 必须为非空且长度不超过 256 的字符串`)
  }
  return value
}

/** Reject lossy JSON conversion (undefined, cycles, getters, class instances, NaN).
 * Sort object keys, copy all values, and bound traversal before stringify. */
function normalizeMetadata(input: unknown): { metadata: { [key: string]: Json }; digest: string } {
  const visiting = new Set<object>()
  let nodes = 0
  let budget = 0
  const visit = (value: unknown, depth: number): Json => {
    if (++nodes > 8192 || depth > 32) fail('INVALID_METADATA', 'metadata 结构过大或过深')
    if (typeof value === 'string') {
      budget += Buffer.byteLength(value)
      if (budget > 64 * 1024) fail('INVALID_METADATA', 'metadata 超过 64 KiB')
      return value
    }
    if (value === null || typeof value === 'boolean') return value
    if (typeof value === 'number' && Number.isFinite(value)) return Object.is(value, -0) ? 0 : value
    if (!value || typeof value !== 'object') fail('INVALID_METADATA', 'metadata 必须为 JSON 安全值')
    const proto = Object.getPrototypeOf(value)
    if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) {
      fail('INVALID_METADATA', 'metadata 不支持类实例')
    }
    if (visiting.has(value)) fail('INVALID_METADATA', 'metadata 不支持循环引用')
    visiting.add(value)
    const descriptors = Object.getOwnPropertyDescriptors(value)
    if (Object.getOwnPropertySymbols(value).length ||
        Object.values(descriptors).some(d => !('value' in d))) {
      fail('INVALID_METADATA', 'metadata 不支持 Symbol 或访问器')
    }
    let out: Json
    if (Array.isArray(value)) {
      if (value.length > 8192 || Object.keys(descriptors).some(k => k !== 'length' && !/^(0|[1-9]\d*)$/.test(k))) {
        fail('INVALID_METADATA', 'metadata 数组不合法')
      }
      out = Array.from({ length: value.length }, (_, i) => {
        if (!descriptors[i]) fail('INVALID_METADATA', 'metadata 不支持稀疏数组')
        return visit(descriptors[i].value, depth + 1)
      })
    } else {
      const object: { [key: string]: Json } = Object.create(null)
      for (const key of Object.keys(descriptors).sort()) {
        if (!descriptors[key].enumerable || (depth === 0 && RESERVED.has(key)) ||
            ['__proto__', 'constructor', 'prototype'].includes(key)) {
          fail('INVALID_METADATA', 'metadata 包含保留字段或不可枚举字段')
        }
        budget += Buffer.byteLength(key)
        if (budget > 64 * 1024) fail('INVALID_METADATA', 'metadata 超过 64 KiB')
        object[key] = visit(descriptors[key].value, depth + 1)
      }
      out = object
    }
    visiting.delete(value)
    return out
  }
  const metadata = visit(input === undefined ? {} : input, 0)
  if (!metadata || Array.isArray(metadata) || typeof metadata !== 'object') {
    fail('INVALID_METADATA', 'metadata 根值必须为对象')
  }
  const encoded = JSON.stringify(metadata)
  if (Buffer.byteLength(encoded) > 64 * 1024) fail('INVALID_METADATA', 'metadata 超过 64 KiB')
  return { metadata, digest: hash(encoded) }
}

@Injectable()
export class ImageAssetImporter {
  private readonly db: ImportDatabase
  private readonly root: string
  private readonly options: ImageImportOptions

  // Explicit tokens: Nest must not try to resolve the options interface as Object.
  // Construction intentionally performs no filesystem IO.
  constructor(
    @Inject(DatabaseService) db: DatabaseService,
    @Optional() @Inject(IMAGE_IMPORT_OPTIONS) options?: ImageImportOptions,
  ) {
    this.db = db as unknown as ImportDatabase
    this.options = options ?? {}
    this.root = resolve(this.options.root ??
      process.env.AI_ASSET_ROOT ?? join(process.env.STORAGE_PATH ?? './storage', 'assets'))
  }

  private serial<T>(operationId: string, action: () => Promise<T>): Promise<T> {
    let map = queues.get(this.db)
    if (!map) { map = new Map(); queues.set(this.db, map) }
    const previous = map.get(operationId) ?? Promise.resolve()
    const result = previous.then(action)
    const tail = result.then(() => undefined, () => undefined)
    map.set(operationId, tail)
    void tail.then(() => { if (map!.get(operationId) === tail) map!.delete(operationId) })
    return result
  }

  private async database<T>(action: () => T | Promise<T>): Promise<T> {
    try { return await action() }
    catch (error) {
      const e = error as { name?: string; code?: string; operationId?: string }
      if (e?.name === 'FileStoreError') {
        throw new ImageImportError(
          e.code === 'UNKNOWN_OUTCOME' ? 'UNKNOWN' : 'FILESTORE_ERROR',
          'FileStore 提交未确认；保留 receipt 和文件证据，须先恢复 FileStore journal 再 recover',
          e.operationId, e.code, { cause: error },
        )
      }
      throw error
    }
  }

  private async lookup(operationId: string, userId: string): Promise<ImageImportReceipt | null> {
    const receipt = await this.database(() => this.db.assetImport.findUnique({ where: { operationId } }))
    if (receipt && receipt.userId !== userId) fail('NOT_FOUND', '导入操作不存在或无权访问')
    return receipt
  }

  private updateReceipt(id: string, data: Record<string, unknown>): Promise<ImageImportReceipt> {
    return this.database(() => this.db.$transaction(tx =>
      tx.assetImport.update({ where: { id }, data })))
  }

  async readReceipt(operationId: string, userId: string): Promise<ImageImportReceipt | null> {
    identifier(operationId, 'operationId'); identifier(userId, 'userId')
    return this.serial(operationId, async () => {
      const receipt = await this.lookup(operationId, userId)
      return receipt ? JSON.parse(JSON.stringify(receipt)) as ImageImportReceipt : null
    })
  }

  async importImage(input: ImageImportInput): Promise<ImageImportResult> {
    // Snapshot identity/metadata before awaiting the shared queue.
    const operationId = identifier(input.operationId, 'operationId')
    const userId = identifier(input.userId, 'userId')
    const sourcePath = identifierPath(input.sourcePath)
    const taskId = input.taskId === undefined ? null : identifier(input.taskId, 'taskId')
    const executionId = input.executionId === undefined ? null : identifier(input.executionId, 'executionId')
    const normalized = normalizeMetadata(input.metadata)
    const sourceHash = input.sourceHash
    if (sourceHash !== undefined && (typeof sourceHash !== 'string' || !/^[a-f0-9]{64}$/i.test(sourceHash))) {
      fail('INVALID_SOURCE_HASH', 'sourceHash 必须为 SHA-256 十六进制字符串')
    }
    return this.serial(operationId, async () => {
      let receipt = await this.lookup(operationId, userId)
      if (receipt && (receipt.taskId !== taskId || receipt.executionId !== executionId ||
          receipt.metadataDigest !== normalized.digest)) fail('IDENTITY_CONFLICT', '导入身份或 metadata 不一致')
      await this.assertOwnership(this.db, userId, taskId, executionId)
      let bytes: Buffer
      try { bytes = this.readBounded(sourcePath) }
      catch (error) {
        if (errno(error) === 'ENOENT') fail('SOURCE_MISSING', '源文件不存在；已有操作请使用 recover(operationId, userId)')
        throw error
      }
      const png = validatePng(bytes)
      if (sourceHash !== undefined && png.sha256 !== sourceHash.toLowerCase()) {
        fail('SOURCE_HASH_MISMATCH', '源文件与 sourceHash 不一致')
      }
      if (receipt && (receipt.sha256 !== png.sha256 || receipt.pixelSha256 !== png.pixelSha256 ||
          receipt.sizeBytes !== png.sizeBytes)) fail('CONTENT_CONFLICT', '相同 operationId 的图片内容不一致')
      const existing = receipt !== null
      if (!receipt) {
        const rootPath = this.ensureRoot()
        const directory = join(rootPath, randomUUID())
        const now = new Date().toISOString()
        const prepared: ImageImportReceipt = {
          ...png, id: randomUUID(), operationId, userId, taskId, executionId,
          assetId: randomUUID(), rootPath, directory, storagePath: join(directory, 'image.png'),
          tempPath: join(directory, `${randomUUID()}.tmp`), abandonedTempPaths: [],
          metadata: normalized.metadata, metadataDigest: normalized.digest,
          status: 'PREPARED', assetRevision: 0, createdAt: now, updatedAt: now,
        }
        receipt = await this.database(() => this.db.$transaction(tx =>
          tx.assetImport.create({ data: prepared })))
        await this.hook('afterPrepared', receipt!)
      }
      return this.finish(receipt!, existing, bytes)
    })
  }

  async recover(operationId: string, userId: string): Promise<ImageImportResult> {
    identifier(operationId, 'operationId'); identifier(userId, 'userId')
    return this.serial(operationId, async () => {
      const receipt = await this.lookup(operationId, userId)
      if (!receipt) fail('NOT_FOUND', '导入操作不存在或无权访问')
      await this.assertOwnership(this.db, userId, receipt.taskId, receipt.executionId)
      return this.finish(receipt, true)
    })
  }

  private async assertOwnership(db: ImportDatabase, userId: string, taskId: string | null, executionId: string | null) {
    if (taskId) {
      const task = await this.database(() => db.task.findUnique({ where: { id: taskId } }))
      if (!task || task.userId !== userId) fail('OWNER_CONFLICT', '任务不存在或不属于当前用户')
    }
    if (executionId) {
      const execution = await this.database(() => db.execution.findUnique({ where: { id: executionId } }))
      if (!execution || execution.userId !== userId || (taskId && execution.taskId !== taskId)) {
        fail('OWNER_CONFLICT', '执行不存在或与用户、任务不匹配')
      }
      // Even when taskId was omitted, the execution's parent must exist and belong to this user.
      const parent = await this.database(() => db.task.findUnique({ where: { id: execution.taskId } }))
      if (!parent || parent.userId !== userId) fail('OWNER_CONFLICT', '执行所属任务归属不匹配')
    }
  }

  /** A bounded FD snapshot; never readFile(sourcePath), follow a leaf symlink,
   * or allocate based on an untrusted length. Reject identity/size/time changes. */
  private readBounded(path: string, archive = false): Buffer {
    const read = <T>(operation: string, action: () => T): T =>
      archive ? archiveRead(operation, action) : action()
    const before = read('lstat', () => lstatSync(path))
    if (!before.isFile() || before.isSymbolicLink()) fail('INVALID_FILE', '只允许普通文件，拒绝叶 symlink')
    if (before.size > PNG_MAX_BYTES) fail('FILE_TOO_LARGE', '图片超过 16 MiB')
    const fd = read('open', () =>
      openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK))
    let failed = false
    let primaryError: unknown
    let closeFailed = false
    let closeError: unknown
    let bytes: Buffer
    try {
      const opened = read('fstat', () => fstatSync(fd))
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
          opened.size !== before.size || opened.size > PNG_MAX_BYTES ||
          opened.mtimeMs !== before.mtimeMs || opened.ctimeMs !== before.ctimeMs) {
        fail('SOURCE_CHANGED', '文件身份或长度发生变化')
      }
      const chunks: Buffer[] = []
      let total = 0
      while (true) {
        const chunk = Buffer.alloc(Math.min(64 * 1024, PNG_MAX_BYTES + 1 - total))
        const count = read('read', () => readSync(fd, chunk, 0, chunk.length, null))
        if (!count) break
        total += count
        if (total > PNG_MAX_BYTES) fail('FILE_TOO_LARGE', '图片超过 16 MiB')
        chunks.push(chunk.subarray(0, count))
      }
      const after = read('fstat', () => fstatSync(fd))
      const leaf = read('lstat', () => lstatSync(path))
      if (total !== opened.size || after.size !== opened.size ||
          after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
          !leaf.isFile() || leaf.isSymbolicLink() || leaf.dev !== opened.dev || leaf.ino !== opened.ino ||
          leaf.size !== opened.size || leaf.mtimeMs !== after.mtimeMs || leaf.ctimeMs !== after.ctimeMs) {
        fail('SOURCE_CHANGED', '读取期间文件发生变化')
      }
      bytes = Buffer.concat(chunks, total)
    } catch (error) {
      failed = true
      primaryError = error
      throw error
    } finally {
      if (!archive) closeSync(fd)
      else {
        try { closeSync(fd) }
        catch (error) {
          closeFailed = true
          closeError = error
          // Cleanup must not replace the original read/identity failure.
          if (primaryError instanceof ImageImportReadError) primaryError.cleanupError = error
        }
      }
    }
    if (closeFailed && !failed) throw new ImageImportCloseError(closeError)
    return bytes
  }

  private ensureRoot(create = true): string {
    const initial = this.statOrNull(this.root)
    if (initial?.isSymbolicLink() || (initial && !initial.isDirectory())) fail('UNSAFE_PATH', '资产根目录不得为叶 symlink 或文件')
    if (!initial) {
      if (!create) lstatSync(this.root) // ENOENT, without recreating a missing archive root.
      mkdirSync(this.root, { recursive: true, mode: 0o700 })
    }
    const leaf = lstatSync(this.root)
    if (!leaf.isDirectory() || leaf.isSymbolicLink()) fail('UNSAFE_PATH', '资产根目录不安全')
    const canonical = realpathSync(this.root)
    const actual = lstatSync(canonical)
    if (actual.dev !== leaf.dev || actual.ino !== leaf.ino) fail('UNSAFE_PATH', '资产根目录身份变化')
    if (actual.uid !== process.getuid?.() || (actual.mode & 0o022) !== 0) {
      fail('UNSAFE_PATH', '资产根目录必须归当前用户所有且不可由组或其他用户写入')
    }
    // Refuse ancestors whose entries can be replaced by another local user.
    // Root-owned sticky temp directories are safe for our own private child.
    let ancestor = dirname(canonical)
    const parents: string[] = []
    while (true) {
      const stat = lstatSync(ancestor)
      const trustedOwner = stat.uid === 0 || stat.uid === process.getuid?.()
      const stickyRoot = stat.uid === 0 && (stat.mode & 0o1000) !== 0
      if (!stat.isDirectory() || stat.isSymbolicLink() || !trustedOwner ||
          ((stat.mode & 0o022) !== 0 && !stickyRoot)) {
        fail('UNSAFE_PATH', '资产根目录祖先不可信')
      }
      parents.push(ancestor)
      if (dirname(ancestor) === ancestor) break
      ancestor = dirname(ancestor)
    }
    // Always resync, including retry after mkdir succeeded but fsync failed.
    // Child-to-parent sync also covers recursively created root ancestors.
    this.syncDirectory(canonical)
    for (const parent of parents) this.syncDirectory(parent)
    return canonical
  }

  private statOrNull(path: string): Stats | null {
    try { return lstatSync(path) }
    catch (error) { if (errno(error) === 'ENOENT') return null; throw error }
  }

  private checkPaths(receipt: ImageImportReceipt, create: boolean) {
    const root = this.ensureRoot(create)
    if (root !== receipt.rootPath || !UUID.test(basename(receipt.directory)) ||
        dirname(receipt.directory) !== root || receipt.storagePath !== join(receipt.directory, 'image.png') ||
        dirname(receipt.tempPath) !== receipt.directory || !UUID.test(basename(receipt.tempPath, '.tmp')) ||
        !receipt.tempPath.endsWith('.tmp')) fail('UNSAFE_PATH', 'receipt 路径不合法或根目录已变化')
    let stat = this.statOrNull(receipt.directory)
    if (!stat && create) {
      mkdirSync(receipt.directory, { mode: 0o700 })
      this.syncDirectory(root)
      stat = lstatSync(receipt.directory)
    }
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink() ||
        stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 ||
        realpathSync(receipt.directory) !== receipt.directory)) {
      fail('UNSAFE_PATH', 'receipt 私有目录不安全')
    }
    if (stat) this.syncDirectory(root)
  }

  private syncDirectory(path: string) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try { fsyncSync(fd) } finally { closeSync(fd) }
  }

  private verifyFile(path: string, receipt: ImageImportReceipt): void {
    const stat = archiveRead('lstat', () => lstatSync(path))
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) fail('UNSAFE_PATH', '归档文件必须归当前用户所有且保持私有权限')
    const png = validatePng(this.readBounded(path, true))
    if (png.sha256 !== receipt.sha256 || png.pixelSha256 !== receipt.pixelSha256 ||
        png.sizeBytes !== receipt.sizeBytes || png.width !== receipt.width || png.height !== receipt.height) {
      fail('HASH_MISMATCH', '归档文件与 receipt 不一致')
    }
  }

  private async verifyArchive(receipt: ImageImportReceipt): Promise<void> {
    try { this.verifyFile(receipt.storagePath, receipt) }
    catch (error) {
      if (error instanceof ImageImportReadError || error instanceof ImageImportCloseError) throw error
      return this.integrity(receipt, errno(error) ?? 'INVALID_ARCHIVE')
    }
  }

  private async integrity(receipt: ImageImportReceipt, reason: string): Promise<never> {
    // A blocked/unknown FileStore must not be force-written; propagate its journal ID.
    await this.updateReceipt(receipt.id, {
      status: 'INTEGRITY_ERROR', integrityReason: reason, updatedAt: new Date().toISOString(),
    })
    fail('INTEGRITY_ERROR', `归档完整性错误：${reason}；记录和文件证据已保留`)
  }

  private async finish(receipt: ImageImportReceipt, existing: boolean, bytes?: Buffer): Promise<ImageImportResult> {
    // UNKNOWN registration may already be visible in the in-memory snapshot.
    // Do not report it as durable REGISTERED until FileStore journal recovery.
    if (this.db.ready === false) {
      const error = this.db.lastError
      throw new ImageImportError(
        error?.code === 'UNKNOWN_OUTCOME' ? 'UNKNOWN' : 'FILESTORE_ERROR',
        'FileStore 有未确认操作；须先恢复 journal 再 recover',
        error?.operationId, error?.code,
      )
    }
    if (receipt.status === 'INTEGRITY_ERROR') fail('INTEGRITY_ERROR', '操作已标记完整性错误，不会重建或覆盖')
    try { this.checkPaths(receipt, receipt.status === 'PREPARED' && bytes !== undefined) }
    catch (error) {
      if (errno(error) !== 'ENOENT') throw error
      if (receipt.status === 'REGISTERED' || receipt.status === 'FILE_COMMITTED') {
        return this.integrity(receipt, 'FILE_MISSING')
      }
      fail('INCOMPLETE', '资产根目录不存在；保留 receipt，等待原始图片')
    }
    const final = archiveRead('lstat', () => this.statOrNull(receipt.storagePath))
    if (final) {
      await this.verifyArchive(receipt)
      // A crash may have happened immediately after rename, before parent fsync.
      const fd = openSync(receipt.storagePath, constants.O_RDONLY | constants.O_NOFOLLOW)
      try { fsyncSync(fd) } finally { closeSync(fd) }
      this.syncDirectory(receipt.directory)
    } else if (receipt.status === 'REGISTERED' || receipt.status === 'FILE_COMMITTED') {
      return this.integrity(receipt, 'FILE_MISSING')
    } else {
      let temp = archiveRead('lstat', () => this.statOrNull(receipt.tempPath))
      if (temp) {
        try { this.verifyFile(receipt.tempPath, receipt) }
        catch (error) {
          if (error instanceof ImageImportReadError || error instanceof ImageImportCloseError) throw error
          if (!bytes) fail('INCOMPLETE', '临时文件不完整或校验失败；保留原证据，需要使用原始图片重新 import')
          if (receipt.abandonedTempPaths.length >= 32) {
            fail('INCOMPLETE', '临时文件失败次数已达上限；所有证据保留，需人工检查')
          }
          // Persist the replacement path BEFORE creating it; never truncate/delete evidence.
          const next = join(receipt.directory, `${randomUUID()}.tmp`)
          receipt = await this.updateReceipt(receipt.id, {
            tempPath: next, abandonedTempPaths: [...receipt.abandonedTempPaths, receipt.tempPath],
            updatedAt: new Date().toISOString(),
          })
          temp = null
        }
      }
      if (!temp) {
        if (!bytes) fail('INCOMPLETE', '没有已提交文件或完整临时文件；保留 receipt，等待原始图片')
        const fd = openSync(receipt.tempPath,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
        try {
          let offset = 0
          while (offset < bytes.length) {
            const written = writeSync(fd, bytes, offset, Math.min(64 * 1024, bytes.length - offset))
            if (written <= 0) fail('FILE_WRITE_FAILED', '临时文件写入未取得进展')
            offset += written
          }
          fsyncSync(fd)
        } finally { closeSync(fd) }
        this.syncDirectory(receipt.directory)
        await this.hook('afterTempWrite', receipt)
        this.verifyFile(receipt.tempPath, receipt)
      }
      // A recovered complete temp may have crashed before fsync; sync it again.
      const fd = openSync(receipt.tempPath, constants.O_RDONLY | constants.O_NOFOLLOW)
      try { fsyncSync(fd) } finally { closeSync(fd) }
      // The only writer is the shared DB/op queue in this randomly named 0700 directory.
      // Never replace a pre-existing final, including a dangling symlink.
      this.checkPaths(receipt, false)
      if (archiveRead('lstat', () => this.statOrNull(receipt.storagePath))) {
        await this.verifyArchive(receipt)
      } else {
        renameSync(receipt.tempPath, receipt.storagePath)
      }
      this.syncDirectory(receipt.directory)
      await this.verifyArchive(receipt)
      await this.hook('afterFileCommit', receipt)
    }
    if (receipt.status === 'REGISTERED') {
      const asset = await this.database(() => this.db.asset.findUnique({ where: { id: receipt.assetId } }))
      if (!this.assetMatches(asset, receipt)) return this.integrity(receipt, 'ASSET_MISSING_OR_CHANGED')
      return this.result(receipt, existing, Number(asset!.revision))
    }
    if (receipt.status !== 'FILE_COMMITTED') {
      receipt = await this.updateReceipt(receipt.id, {
        status: 'FILE_COMMITTED', updatedAt: new Date().toISOString(),
      })
    }
    await this.hook('beforeRegister', receipt)
    await this.database(() => this.db.$transaction(async tx => {
      const current = await tx.assetImport.findUnique({ where: { id: receipt.id } }) as ImageImportReceipt | null
      if (!current || current.userId !== receipt.userId || current.sha256 !== receipt.sha256 ||
          current.operationId !== receipt.operationId || current.assetId !== receipt.assetId ||
          current.taskId !== receipt.taskId || current.executionId !== receipt.executionId ||
          current.storagePath !== receipt.storagePath || current.metadataDigest !== receipt.metadataDigest) {
        fail('IDENTITY_CONFLICT', '事务内 receipt 身份不一致')
      }
      if (current.status !== 'FILE_COMMITTED' && current.status !== 'REGISTERED') {
        fail('INTEGRITY_ERROR', '事务内 receipt 状态不可注册；证据已保留')
      }
      await this.assertOwnership(tx, receipt.userId, receipt.taskId, receipt.executionId)
      const asset = await tx.asset.findUnique({ where: { id: receipt.assetId } })
      if (asset && !this.assetMatches(asset, receipt)) fail('INTEGRITY_ERROR', 'Asset 身份冲突；证据已保留')
      if (!asset && current.status === 'REGISTERED') {
        fail('INTEGRITY_ERROR', '已登记 Asset 缺失；不会重建')
      }
      if (!asset) {
        await tx.asset.create({ data: {
          id: receipt.assetId, userId: receipt.userId, taskId: receipt.taskId,
          executionId: receipt.executionId, name: 'image.png', type: 'image', isPublic: false,
          mimeType: receipt.mimeType, sizeBytes: receipt.sizeBytes, width: receipt.width,
          height: receipt.height, sha256: receipt.sha256, pixelSha256: receipt.pixelSha256,
          importOperationId: receipt.operationId,
          storagePath: receipt.storagePath, revision: receipt.assetRevision,
          metadata: JSON.parse(JSON.stringify(receipt.metadata)),
          createdAt: receipt.createdAt, updatedAt: new Date().toISOString(),
        } })
      }
      await tx.assetImport.update({ where: { id: receipt.id }, data: {
        status: 'REGISTERED', updatedAt: new Date().toISOString(),
      } })
    }))
    await this.hook('afterRegister', { ...receipt, status: 'REGISTERED' })
    return this.result(receipt, existing)
  }

  private assetMatches(asset: Record<string, unknown> | null, receipt: ImageImportReceipt): boolean {
    if (!asset || asset.userId !== receipt.userId || (asset.taskId ?? null) !== receipt.taskId ||
        (asset.executionId ?? null) !== receipt.executionId || asset.storagePath !== receipt.storagePath ||
        asset.mimeType !== receipt.mimeType || asset.sha256 !== receipt.sha256 ||
        asset.pixelSha256 !== receipt.pixelSha256 || asset.sizeBytes !== receipt.sizeBytes ||
        asset.width !== receipt.width || asset.height !== receipt.height ||
        asset.importOperationId !== receipt.operationId ||
        !Number.isSafeInteger(asset.revision) || Number(asset.revision) < 0) return false
    try { return normalizeMetadata(asset.metadata).digest === receipt.metadataDigest }
    catch { return false }
  }

  private result(receipt: ImageImportReceipt, existing: boolean, revision = receipt.assetRevision): ImageImportResult {
    return {
      assetId: receipt.assetId, storagePath: receipt.storagePath, mimeType: receipt.mimeType,
      sizeBytes: receipt.sizeBytes, width: receipt.width, height: receipt.height,
      sha256: receipt.sha256, revision, existing,
    }
  }

  private async hook(point: ImageImportHookPoint, receipt: ImageImportReceipt) {
    await this.options.hooks?.[point]?.(JSON.parse(JSON.stringify(receipt)) as ImageImportReceipt)
  }
}

function identifierPath(value: unknown): string {
  if (typeof value !== 'string' || !value || value.includes('\0')) fail('INVALID_INPUT', 'sourcePath 不合法')
  return resolve(value)
}
