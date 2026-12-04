/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars -- This is a
   Prisma-replacement shim whose method signatures must accept the call sites' argument/return shapes
   without re-creating the entire Prisma type system, so `any` and ignored `_` params are deliberate. */
import { Global, Injectable, Logger, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { seedIfEmpty } from './seed'

/**
 * Local-file persistence that replaces Prisma/MySQL for small, single-machine
 * deployments (< 10 users). It deliberately mimics the subset of the Prisma
 * Client call surface this app uses (findUnique/findFirst/findMany/create/
 * update/updateMany/delete/deleteMany/count/upsert/$transaction/$queryRaw) so
 * controllers need no changes. Every model is a JSON document under
 * storage/<model>.json.
 *
 * Design notes:
 *  - One process owns a storage-directory lock. Writes are serialized inside
 *    that process, and a second process is rejected instead of racing files.
 *  - A write operation prepares complete collection snapshots, writes and
 *    fsyncs temporary files, then atomically renames them. A durable journal
 *    records before/after content and per-file progress for crash recovery.
 *  - A cross-file commit is recoverable, not a filesystem transaction. On
 *    restart, a partially applied PREPARED operation is rolled back unless
 *    every target file already matches its after hash.
 */

type Row = Record<string, any> & { id: string }
type Where = Record<string, unknown>
type ManyArgs = { where?: Where; orderBy?: unknown; take?: number; skip?: number; include?: unknown; select?: unknown }
type UniqueArgs = { where: Where; include?: unknown; select?: unknown }
type CreateArgs = { data: Record<string, unknown>; include?: unknown; select?: unknown }
type UpdateArgs = { where: Where; data: Record<string, unknown>; include?: unknown; select?: unknown }
type UpdateManyArgs = { where?: Where; data: Record<string, unknown> }
type CountArgs = { where?: Where }
type DeleteArgs = { where: Where }

const MODEL_NAMES = ['aIService', 'aIModel', 'asset', 'assetImport', 'article', 'auditLog', 'contentSeries', 'execution', 'factoryAutomation', 'hotspotDataset', 'imagePlan', 'permission', 'pipeline', 'qualityGate', 'refreshSession', 'reviewFeedback', 'role', 'rolePermission', 'stage', 'task', 'topicSelection', 'user', 'workflow', 'workflowVersion'] as const
const JOURNAL_FILE = '.filestore-operations.json'
const JOURNAL_ARCHIVE_FILE = '.filestore-operations.archive.json'
const LOCK_FILE = '.filestore.lock'
const MAX_JOURNAL_ENTRIES = 24
const MAX_ARCHIVE_ENTRIES = 200
type JournalStatus = 'PREPARED' | 'COMMITTED' | 'ROLLED_BACK'
type JournalFile = {
  name: string
  path: string
  tempPath: string
  backupPath: string
  before: string
  after: string
  beforeHash: string
  afterHash: string
  progress: 'PENDING' | 'REPLACED' | 'RESTORED'
}
type JournalEntry = { id: string; status: JournalStatus; createdAt: string; updatedAt: string; files: JournalFile[] }
type StoreOptions = {
  root?: string
  transaction?: boolean
  data?: Map<string, Row[]>
  files?: Map<string, string>
  faultInjection?: { failJournalStatus?: JournalStatus; failAfterReplace?: number }
}

/** Prisma-model facade: methods this codebase uses. Return rows so
 * downstream .map/ofilter callbacks get typed arguments instead of implicit any. */
export interface Facade {
  findUnique(args?: any): any
  findUniqueOrThrow(args?: any): any
  findFirst(args?: any): any
  findFirstOrThrow(args?: any): any
  findMany(args?: any): any
  count(args?: any): number
  create(args?: any): any
  createMany(args?: any): { count: number }
  update(args?: any): any
  updateMany(args?: any): { count: number }
  delete(args?: any): any
  deleteMany(args?: any): { count: number }
  upsert(args?: any): any
}

/** Keep the same export so ai.service / common.http imports remain unchanged. */
export function isDatabaseUnavailable(error: unknown) {
  const e = error as { code?: string; name?: string }
  return e?.name === 'FileStoreError' || e?.name === 'PrismaClientInitializationError' ||
    ['FILE_READ_FAILED', 'FILE_WRITE_FAILED'].includes(e?.code ?? '')
}

/** Translate Prisma-style `where` into a JS predicate for a file row. */
function matches(row: Row, where?: Where): boolean {
  if (!where) return true
  for (const [key, expected] of Object.entries(where)) {
    if (key === 'OR') {
      if (!Array.isArray(expected) || !(expected as Where[]).some(w => matches(row, w))) return false
      continue
    }
    if (key === 'AND') {
      if (!Array.isArray(expected) || !(expected as Where[]).every(w => matches(row, w))) return false
      continue
    }
    const actual: any = row[key]
    if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
      const op = expected as Record<string, unknown>
      if ('equals' in op) { if (actual !== op.equals) return false; }
      else if ('not' in op) { if (actual === op.not) return false; }
      else if ('in' in op) { if (!(op.in as unknown[]).includes(actual)) return false; }
      else if ('notIn' in op) { if ((op.notIn as unknown[]).includes(actual)) return false; }
      else if ('contains' in op) { if (!String(actual ?? '').includes(String(op.contains))) return false; }
      else if ('startsWith' in op) { if (!String(actual ?? '').startsWith(String(op.startsWith))) return false; }
      else if ('endsWith' in op) { if (!String(actual ?? '').endsWith(String(op.endsWith))) return false; }
      else if ('lt' in op) { if (!((actual as any) < (op as any).lt)) return false; }
      else if ('lte' in op) { if (!((actual as any) <= (op as any).lte)) return false; }
      else if ('gt' in op) { if (!((actual as any) > (op as any).gt)) return false; }
      else if ('gte' in op) { if (!((actual as any) >= (op as any).gte)) return false; }
      else {
        // Prisma composite unique key (e.g. roleId_permissionId): a row is a
        // candidate only when it carries every part field; then all must match.
        const parts = key.split('_')
        if (parts.length > 1) {
          if (!parts.every(part => part in row)) continue
          if (!parts.every(part => row[part] === (op as Record<string, unknown>)[part])) return false
          continue
        }
        // Relation-level filter (e.g. `service: { enabled: true }`): a single-table
        // shim cannot join; be permissive and let include/select resolve relations
        // rather than silently dropping every row.
        if (actual === undefined || actual === null || typeof actual !== 'object') continue
        return false
      }
      continue
    }
    // Prisma treats `field: null` as "column IS NULL", including absent/undefined rows.
    if (expected === null) { if (actual !== null && actual !== undefined) return false; continue }
    if (actual !== expected) return false
  }
  return true
}

function orderBy(rows: Row[], spec?: unknown): Row[] {
  if (!spec) return rows
  const list = Array.isArray(spec) ? spec : [spec]
  return [...rows].sort((a, b) => {
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue
      for (const [field, dir] of Object.entries(entry as Record<string, unknown>)) {
        if (dir !== 'asc' && dir !== 'desc') continue
        const av = a[field], bv = b[field]
        if (av === bv) continue
        const cmp = av === undefined ? 1 : bv === undefined ? -1 : (av as any) < (bv as any) ? -1 : 1
        return dir === 'asc' ? cmp : -cmp
      }
    }
    return 0
  })
}

function selectRow(row: Row, select?: unknown): Row {
  if (!select || typeof select !== 'object') return row
  const keys = Object.keys(select as Record<string, unknown>)
  if (!keys.length) return row
  const out: Row = { id: (row as any).id } as Row
  for (const key of keys) if (row[key] !== undefined) out[key] = row[key]
  return out
}

function genId(seed: string) {
  return createHash('sha1').update(`${seed}:${randomUUID()}`).digest('hex').slice(0, 24)
}

/** Prisma @default values the file store must apply on create (schema-based). */
const DEFAULTS: Record<string, Record<string, unknown>> = {
  user: { enabled: true, forceChangePassword: true, tokenVersion: 0 },
  role: { enabled: true, builtIn: false },
  task: { kind: 'video', status: 'QUEUED', progress: 0, stageIndex: 0, retries: 0, approved: false, isPublic: false, elapsed: 0, estimated: 0, cover: '', productionRole: 'legacy' },
  contentSeries: { requireHumanReview: true },
  factoryAutomation: { busy: false },
  reviewFeedback: { status: 'open', appliedCount: 0 },
  aIService: { enabled: true },
  aIModel: { enabled: true },
  execution: { status: 'QUEUED' },
  workflow: { status: 'DRAFT', version: '1' },
  asset: { isPublic: false },
  article: { contentRevision: 0, reviewStatus: 'PENDING', status: 'DRAFT' },
  imagePlan: { promptRevision: 0, status: 'PLANNED', retryCount: 0 },
  pipeline: { enabled: true, version: '1' },
  stage: { position: 0 },
  qualityGate: { threshold: 80, enabled: true },
}
function withDefaults(model: string, data: Record<string, unknown>): Record<string, unknown> {
  const fill = DEFAULTS[model]
  if (!fill) return data
  const out = { ...fill, ...data }
  // Never overwrite an explicit null count of objects with a default.
  return out
}
function rowData(model: string, data: Record<string, unknown>): Record<string, unknown> {
  const now = new Date().toISOString()
  const times = model === 'task' || model === 'execution' ? { createdAt: now, updatedAt: now } : {}
  return { revision: 0, ...times, ...withDefaults(model, data) }
}
function withoutRevision(where?: Where): Where | undefined {
  if (!where || !('revision' in where)) return where
  const copy = { ...where }
  delete copy.revision
  return copy
}

/** Resolve Prisma atomic update operators (increment/decrement/set/...). */
function applyUpdate(row: Row, data: Record<string, unknown>, model: string): void {
  if (model === 'task' && data.updatedAt === undefined) {
    const previous = Date.parse(row.updatedAt)
    row.updatedAt = new Date(Math.max(Date.now(), Number.isFinite(previous) ? previous + 1 : 0)).toISOString()
  }
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const op = value as Record<string, unknown>
      if ('set' in op) { row[key] = op.set; continue }
      if ('increment' in op) { row[key] = Number(row[key] ?? 0) + Number(op.increment); continue }
      if ('decrement' in op) { row[key] = Number(row[key] ?? 0) - Number(op.decrement); continue }
      if ('multiply' in op) { row[key] = Number(row[key] ?? 0) * Number(op.multiply); continue }
      if ('divide' in op) { row[key] = Number(row[key] ?? 0) / Number(op.divide); continue }
      if ('push' in op) { row[key] = [...(row[key] as unknown[] ?? []), op.push]; continue }
      // Plain nested value (e.g. relation write) — assign as-is.
      row[key] = value
      continue
    }
    row[key] = value
  }
}

@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  ready = true
  configured = true
  lastError?: { code: string; message: string; operationId?: string }
  private readonly logger = new Logger(DatabaseService.name)
  private root: string
  private files = new Map<string, string>()
  private data = new Map<string, Row[]>()
  private readonly transaction: boolean
  private readonly faultInjection?: StoreOptions['faultInjection']
  private lockFd?: number
  private lockToken?: string
  private lockIdentity?: { dev: number; ino: number }
  private journal: JournalEntry[] = []
  private blockedOperationId?: string
  private writeTail: Promise<void> = Promise.resolve()

  // Each model facade is a stable property so `this.db.<model>.<method>` works.
  aIService!: Facade
  aIModel!: Facade
  asset!: Facade
  assetImport!: Facade
  article!: Facade
  hotspotDataset!: Facade
  topicSelection!: Facade
  auditLog!: Facade
  contentSeries!: Facade
  execution!: Facade
  factoryAutomation!: Facade
  imagePlan!: Facade
  permission!: Facade
  pipeline!: Facade
  qualityGate!: Facade
  refreshSession!: Facade
  reviewFeedback!: Facade
  role!: Facade
  rolePermission!: Facade
  stage!: Facade
  task!: Facade
  user!: Facade
  workflow!: Facade
  workflowVersion!: Facade

  constructor(options: StoreOptions = {}) {
    this.root = resolve(options.root ?? process.env.STORAGE_PATH ?? './storage')
    this.transaction = options.transaction === true
    this.faultInjection = options.faultInjection
    mkdirSync(this.root, { recursive: true })
    for (const name of MODEL_NAMES) {
      this.files.set(name, join(this.root, `${name}.json`))
    }
    if (this.transaction) {
      this.data = options.data ?? new Map<string, Row[]>()
      if (options.files) this.files = options.files
    } else {
      this.acquireProcessLock()
      this.recoverJournal()
      for (const name of MODEL_NAMES) this.data.set(name, this.read(name))
    }
    for (const name of MODEL_NAMES) {
      ;(this as unknown as Record<string, unknown>)[name] = this.facade(name)
    }
  }

  async onModuleInit() {
    try { await seedIfEmpty(this) }
    catch (error) { this.lastError = { code: 'SEED_FAILED', message: error instanceof Error ? error.message : String(error) } }
  }
  async onModuleDestroy() {
    this.ready = false
    if (this.lockFd !== undefined) {
      const path = join(this.root, LOCK_FILE)
      let ownsPath = false
      try {
        const identity = statSync(path)
        ownsPath = identity.dev === this.lockIdentity?.dev &&
          identity.ino === this.lockIdentity?.ino &&
          readFileSync(path, 'utf8').includes(this.lockToken ?? '')
      } catch { /* the lock was already removed or replaced */ }
      closeSync(this.lockFd)
      this.lockFd = undefined
      if (ownsPath) {
        try { unlinkSync(path) } catch { /* already removed */ }
      }
    }
  }
  check(): Promise<boolean> { return Promise.resolve(this.ready) }

  private read(name: string): Row[] {
    const file = this.files.get(name)!
    if (!existsSync(file)) return []
    try {
      return this.parseRows(readFileSync(file, 'utf8'), name)
    } catch (error) {
      const backup = `${file}.bak`
      for (const candidate of [backup, `${backup}.1`, `${backup}.2`]) {
        if (!existsSync(candidate)) continue
        try {
          const restored = this.parseRows(readFileSync(candidate, 'utf8'), name)
          this.writeAtomic(file, JSON.stringify(restored, null, 2), `backup-restore.${name}`)
          return restored
        } catch { /* try the next historical backup */ }
      }
      throw this.storeError('FILE_READ_FAILED', `无法读取 ${name}.json：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private parseRows(content: string, name: string): Row[] {
    const parsed: unknown = JSON.parse(content)
    if (!Array.isArray(parsed) || !parsed.every(row => row && typeof row === 'object' && typeof (row as Row).id === 'string')) {
      throw new Error(`${name}.json 根值必须是包含字符串 id 的 JSON 数组`)
    }
    return parsed as Row[]
  }

  private storeError(code: string, message: string, operationId?: string) {
    const details = { code, message, ...(operationId && { operationId }) }
    const error = Object.assign(new Error(message), details, { name: 'FileStoreError' })
    this.lastError = details
    return error
  }

  private assertWritable() {
    if (this.blockedOperationId) {
      throw this.storeError('RECOVERY_REQUIRED', 'FileStore 有待恢复操作，请重启后再写入', this.blockedOperationId)
    }
  }

  private acquireProcessLock() {
    const path = join(this.root, LOCK_FILE)
    const token = randomUUID()
    try {
      this.lockFd = openSync(path, 'wx', 0o600)
      this.lockToken = token
      const identity = fstatSync(this.lockFd)
      this.lockIdentity = { dev: identity.dev, ino: identity.ino }
      writeFileSync(this.lockFd, JSON.stringify({
        pid: process.pid, startedAt: new Date().toISOString(), token,
      }), 'utf8')
      fsyncSync(this.lockFd)
    } catch (error) {
      if (this.lockFd !== undefined) {
        closeSync(this.lockFd)
        this.lockFd = undefined
        try { unlinkSync(path) } catch { /* preserve the original error */ }
      }
      if ((error as { code?: string }).code === 'EEXIST') {
        let owner = ''
        try { owner = readFileSync(path, 'utf8') } catch { /* report the lock below */ }
        const pid = Number((owner.match(/"pid"\s*:\s*(\d+)/) ?? [])[1])
        if (pid && pid !== process.pid) {
          try { process.kill(pid, 0); throw this.storeError('FILE_STORE_LOCKED', `存储目录已被进程 ${pid} 使用`) }
          catch (probeError) {
            if ((probeError as { code?: string }).code !== 'ESRCH') throw probeError
            unlinkSync(path)
            this.acquireProcessLock()
            return
          }
        }
        throw this.storeError('FILE_STORE_LOCKED', '存储目录锁文件已存在，无法确认安全所有者')
      }
      throw this.storeError('FILE_LOCK_FAILED', `无法锁定存储目录：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private hash(value: string) {
    return createHash('sha256').update(value).digest('hex')
  }

  private journalPath() { return join(this.root, JOURNAL_FILE) }
  private journalArchivePath() { return join(this.root, JOURNAL_ARCHIVE_FILE) }

  private readJournal(): JournalEntry[] {
    const path = this.journalPath()
    if (!existsSync(path)) return []
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (!Array.isArray(parsed)) throw new Error('操作日志根值必须是数组')
      return parsed as JournalEntry[]
    } catch (error) {
      throw this.storeError('JOURNAL_CORRUPT', `无法读取 FileStore 操作日志：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private writeJournal(entries: JournalEntry[]) {
    const path = this.journalPath()
    const temp = `${path}.tmp`
    try {
      const active = entries.filter(entry => entry.status === 'PREPARED')
      const terminal = entries.filter(entry => entry.status !== 'PREPARED')
      const keep = [...active, ...terminal.slice(-MAX_JOURNAL_ENTRIES)]
      const archived = terminal.slice(0, -MAX_JOURNAL_ENTRIES).map(entry => ({
        id: entry.id,
        status: entry.status,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        files: entry.files.map(file => ({
          name: file.name,
          beforeHash: file.beforeHash,
          afterHash: file.afterHash,
        })),
      }))
      if (archived.length) this.writeArchive(archived)
      const content = JSON.stringify(keep, null, 2)
      const fd = openSync(temp, 'w', 0o600)
      try { writeFileSync(fd, content, 'utf8'); fsyncSync(fd) } finally { closeSync(fd) }
      renameSync(temp, path)
      this.syncDirectory()
      this.journal = keep
    } catch (error) {
      try { unlinkSync(temp) } catch { /* preserve the original error */ }
      throw this.storeError('JOURNAL_WRITE_FAILED', `无法写入 FileStore 操作日志：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private writeArchive(entries: Array<Record<string, unknown>>) {
    const path = this.journalArchivePath()
    const temp = `${path}.tmp`
    let existing: Array<Record<string, unknown>> = []
    if (existsSync(path)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
        if (Array.isArray(parsed)) existing = parsed as Array<Record<string, unknown>>
      } catch { /* the current journal remains authoritative */ }
    }
    const fd = openSync(temp, 'w', 0o600)
    try {
      writeFileSync(fd, JSON.stringify([...existing, ...entries].slice(-MAX_ARCHIVE_ENTRIES), null, 2), 'utf8')
      fsyncSync(fd)
    } finally { closeSync(fd) }
    renameSync(temp, path)
  }

  private syncDirectory() {
    const fd = openSync(this.root, 'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
  }

  private updateJournal(entry: JournalEntry, status?: JournalStatus) {
    if (status && status === this.faultInjection?.failJournalStatus) {
      throw this.storeError('JOURNAL_WRITE_FAILED', `故障注入：无法记录 ${status} 状态`)
    }
    const snapshot = { ...entry, status: status ?? entry.status, updatedAt: new Date().toISOString(),
      files: entry.files.map(file => ({ ...file })) }
    this.writeJournal([...this.journal.filter(item => item.id !== entry.id), snapshot])
  }

  getOperationOutcome(id: string): JournalStatus | 'UNKNOWN' | null {
    const entry = this.journal.find(item => item.id === id)
    if (entry) return entry.status
    const archive = this.journalArchivePath()
    if (!existsSync(archive)) return null
    try {
      const entries: Array<{ id?: string; status?: JournalStatus }> = JSON.parse(readFileSync(archive, 'utf8'))
      const match = entries.find(item => item.id === id)
      return match?.status ?? null
    } catch {
      return 'UNKNOWN'
    }
  }

  private recoverJournal() {
    this.journal = this.readJournal()
    for (const durable of this.journal.filter(item => item.status === 'PREPARED')) {
      const entry = { ...durable, files: durable.files.map(file => ({ ...file })) }
      const allAfter = entry.files.every(file => existsSync(file.path) && this.hash(readFileSync(file.path, 'utf8')) === file.afterHash)
      if (allAfter) {
        this.updateJournal(entry, 'COMMITTED')
        for (const file of entry.files) this.removeIfExists(file.tempPath)
        continue
      }
      try {
        for (const file of entry.files) {
          const current = existsSync(file.path) ? readFileSync(file.path, 'utf8') : ''
          if (this.hash(current) === file.afterHash || file.progress === 'REPLACED') {
            this.writeAtomic(file.path, file.before, `${entry.id}.restore.${file.name}`)
          }
          this.removeIfExists(file.tempPath)
          file.progress = 'RESTORED'
          this.updateJournal(entry)
        }
        this.updateJournal(entry, 'ROLLED_BACK')
      } catch (error) {
        throw this.storeError('RECOVERY_FAILED', `无法恢复操作 ${entry.id}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const referenced = new Set(this.journal.flatMap(entry => entry.files.map(file => file.tempPath)))
    for (const name of readdirSync(this.root)) {
      if (!name.includes('.tmp.') && !name.endsWith('.json.tmp')) continue
      const path = join(this.root, name)
      if (referenced.has(path)) continue
      this.removeIfExists(path)
    }
  }

  private removeIfExists(path: string) {
    try { unlinkSync(path) } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error
    }
  }

  private writeAtomic(path: string, content: string, suffix: string) {
    const temp = `${path}.tmp.${suffix}`
    const fd = openSync(temp, 'w', 0o600)
    try {
      writeFileSync(fd, content, 'utf8')
      fsyncSync(fd)
    } finally { closeSync(fd) }
    if (this.hash(readFileSync(temp, 'utf8')) !== this.hash(content)) {
      this.removeIfExists(temp)
      throw new Error(`临时文件校验失败：${temp}`)
    }
    renameSync(temp, path)
    this.syncDirectory()
  }

  private persistCollections(next: Map<string, Row[]>, previous = this.data) {
    if (this.transaction) return
    const files: JournalFile[] = []
    for (const name of MODEL_NAMES) {
      const before = JSON.stringify(previous.get(name) ?? [], null, 2)
      const after = JSON.stringify(next.get(name) ?? [], null, 2)
      if (before === after) continue
      const path = this.files.get(name)!
      files.push({
        name, path, tempPath: `${path}.tmp.${randomUUID()}`,
        backupPath: `${path}.bak`, before, after,
        beforeHash: this.hash(before), afterHash: this.hash(after), progress: 'PENDING',
      })
    }
    if (!files.length) return
    const entry: JournalEntry = {
      id: randomUUID(), status: 'PREPARED', createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(), files,
    }
    let replaced = 0
    try {
      this.updateJournal(entry, 'PREPARED')
      for (const file of files) {
        const fd = openSync(file.tempPath, 'w', 0o600)
        try { writeFileSync(fd, file.after, 'utf8'); fsyncSync(fd) } finally { closeSync(fd) }
        if (this.hash(readFileSync(file.tempPath, 'utf8')) !== file.afterHash) throw new Error(`临时文件校验失败：${file.name}`)
      }
      for (const file of files) {
        if (existsSync(file.path)) {
          for (const [source, target] of [[`${file.backupPath}.1`, `${file.backupPath}.2`], [file.backupPath, `${file.backupPath}.1`]] as const) {
            if (existsSync(source)) renameSync(source, target)
          }
          this.writeAtomic(file.backupPath, file.before, `${entry.id}.backup.${file.name}`)
        }
        renameSync(file.tempPath, file.path)
        replaced++
        this.syncDirectory()
        file.progress = 'REPLACED'
        if (this.faultInjection?.failAfterReplace === replaced) {
          throw this.storeError('FILE_WRITE_FAILED', `故障注入：第 ${file.name} 个文件替换后中断`)
        }
        this.updateJournal(entry)
      }
      for (const file of files) this.removeIfExists(file.tempPath)
      this.updateJournal(entry, 'COMMITTED')
      this.lastError = undefined
    } catch (error) {
      this.blockedOperationId = entry.id
      this.ready = false
      if (replaced === files.length) {
        for (const [name, rows] of next) this.data.set(name, rows)
        throw this.storeError(
          'UNKNOWN_OUTCOME',
          `操作 ${entry.id} 的文件已完成替换，但最终日志状态未知，请通过 getOperationOutcome("${entry.id}") 查询`,
          entry.id,
        )
      }
      throw this.storeError('FILE_WRITE_FAILED', `无法提交 FileStore 操作 ${entry.id}：${error instanceof Error ? error.message : String(error)}`, entry.id)
    }
  }

  private flush(name: string, previous: Row[]) {
    const next = new Map(this.data)
    next.set(name, this.data.get(name)!)
    this.persistCollections(next, new Map([...this.data].map(([key, rows]) => [key, key === name ? previous : rows])))
  }

  /** Resolve a many-to-many relation (e.g. Role.permissions) through a join
   * collection whose rows reference the current row via a source FK and the
   * target entity via `<singular>Id`. Returns the join rows (which carry the
   * target's `<singular>Id`), or null when no such join exists. */
  private throughRows(row: Row, singular: string): Row[] | null {
    const targetCol = singular + 'Id'
    for (const coll of this.data.values()) {
      if (coll.length === 0) continue
      const sample = coll[0]
      if (!(targetCol in sample)) continue
      // Find the source FK column that references the current row.
      const sourceCol = Object.keys(sample).find(col =>
        col.endsWith('Id') && col !== targetCol && coll.some(c => c[col] === row.id))
      if (!sourceCol) continue
      return coll.filter(c => c[sourceCol] === row.id)
    }
    return null
  }

  /** Attach Prisma-style `include` relations by inferring the target collection
   * from the field name and resolving single/plural or through-table links. */
  private withInclude(row: Row, spec?: unknown): Row {
    if (!spec || typeof spec !== 'object') return row
    const out: Row = { ...row }
    for (const [key, value] of Object.entries(spec as Record<string, unknown>)) {
      const singular = key.replace(/s$/, '')
      const opts = value as { include?: unknown; select?: unknown } | null
      // Many-to-many through a join collection (rolePermission -> permission).
      const viaThrough = row.id !== undefined ? this.throughRows(row, singular) : null
      if (viaThrough) {
        if (value === true) { out[key] = viaThrough; continue }
        if (opts && typeof opts === 'object') {
          if (opts.select) out[key] = viaThrough.map((r: Row) => selectRow(r, opts.select))
          else if (opts.include) out[key] = viaThrough.map((r: Row) => this.withInclude({ ...r }, opts.include))
          else out[key] = viaThrough
        }
        continue
      }
      if (key === 'service') {
        const service = this.data.get('aIService')?.find(s => s.id === row.serviceId)
        out[key] = service ? selectRow(service, opts?.select) : null
        continue
      }
      const child = this.data.get(singular) ?? this.data.get(key)
      if (!child) continue
      const fk = singular + 'Id'
      const related = child.filter((c: Row) => c.id === row.id || c[fk] === row.id || c.id === row[fk] || c[fk] === row.id)
      const single = row[fk] !== undefined || singular === key
      if (value === true) { out[key] = single ? (related[0] ?? null) : related; continue }
      if (opts && typeof opts === 'object') {
        if (single && related[0] && opts.include) out[key] = this.withInclude({ ...related[0] }, opts.include)
        else if (opts.select) out[key] = related.map(r => selectRow(r, opts.select))
        else out[key] = single ? (related[0] ?? null) : related
      }
    }
    return out
  }

  private facade(name: string): Facade {
    const rows = () => this.data.get(name)!
    const present = (row: Row): Row => name === 'task' && row.productionRole === undefined
      ? { ...row, productionRole: 'legacy' }
      : row
    const flush = (previous: Row[]) => {
      try { this.flush(name, previous) }
      catch (error) {
        if ((error as { code?: string }).code !== 'UNKNOWN_OUTCOME') {
          this.data.set(name, previous)
        }
        throw error
      }
    }
    return {
      findUnique: (args?: UniqueArgs) => {
        const row = rows().find(r => matches(r, args?.where))
        return row ? (args?.include ? this.withInclude(present(row), args.include) : present(row)) : null
      },
      findUniqueOrThrow: (args?: UniqueArgs) => {
        const row = rows().find(r => matches(r, args?.where))
        if (!row) throw new Error(`Row not found (${JSON.stringify(args?.where)})`)
        return args?.include ? this.withInclude(present(row), args.include) : present(row)
      },
      findFirst: (args?: ManyArgs) => {
        const row = orderBy(rows(), args?.orderBy).find(r => matches(r, args?.where))
        const out = row ? (args?.include ? this.withInclude(present(row), args.include) : present(row)) : null
        return out ? selectRow(out as Row, args?.select) : null
      },
      findFirstOrThrow: (args?: ManyArgs) => {
        const row = orderBy(rows(), args?.orderBy).find(r => matches(r, args?.where))
        if (!row) throw new Error(`Row not found (${JSON.stringify(args?.where)})`)
        const out = args?.include ? this.withInclude(present(row), args.include) : present(row)
        return selectRow(out as Row, args?.select)
      },
      findMany: (args?: ManyArgs) => {
        let list = orderBy(rows(), args?.orderBy).filter(r => matches(r, args?.where))
        if (args?.skip !== undefined) list = list.slice(args.skip)
        if (args?.take !== undefined) list = list.slice(0, args.take)
        return list.map(r => { const out = args?.include ? this.withInclude(present(r), args.include) : present(r); return selectRow(out as Row, args?.select) })
      },
      count: (args?: CountArgs) => rows().filter(r => matches(r, args?.where)).length,
      create: (args?: CreateArgs) => {
        this.assertWritable()
        const previous = rows().map(row => ({ ...row }))
        const row = { ...rowData(name, args?.data ?? {}), id: (args?.data.id as string) || genId(name) } as Row
        rows().push(row)
        flush(previous)
        return args?.include ? this.withInclude(row, args.include) : row
      },
      createMany: (args?: { data: Record<string, unknown>[] }) => {
        this.assertWritable()
        const previous = rows().map(row => ({ ...row }))
        const created = (args?.data ?? []).map(d => ({ ...rowData(name, d), id: (d.id as string) || genId(name) } as Row))
        rows().push(...created)
        flush(previous)
        return { count: created.length }
      },
      update: (args?: UpdateArgs) => {
        this.assertWritable()
        const target = rows().find(r => matches(r, withoutRevision(args?.where)))
        if (!target) throw new Error(`Row not found (${JSON.stringify(args?.where)})`)
        const previous = rows().map(row => ({ ...row }))
        const expectedRevision = (args?.where as Record<string, unknown> | undefined)?.revision
        if (expectedRevision !== undefined && target.revision !== expectedRevision) throw this.storeError('REVISION_CONFLICT', `行 ${target.id} 版本冲突`)
        applyUpdate(target, args?.data ?? {}, name)
        if ((args?.data ?? {}).revision === undefined) target.revision = Number(target.revision ?? 0) + 1
        flush(previous)
        return args?.include ? this.withInclude(target, args.include) : target
      },
      updateMany: (args?: UpdateManyArgs) => {
        this.assertWritable()
        const previous = rows().map(row => ({ ...row }))
        let count = 0
        const expectedRevision = args?.where?.revision
        const candidates = rows().filter(row => matches(row, withoutRevision(args?.where)))
        for (const row of candidates) {
          if (expectedRevision !== undefined && row.revision !== expectedRevision) continue
          applyUpdate(row, args?.data ?? {}, name)
          if (args?.data.revision === undefined) row.revision = Number(row.revision ?? 0) + 1
          count++
        }
        if (expectedRevision !== undefined && candidates.length > 0 && count === 0) {
          throw this.storeError('REVISION_CONFLICT', `集合 ${name} 中没有匹配版本 ${expectedRevision} 的行`)
        }
        flush(previous)
        return { count }
      },
      delete: (args?: DeleteArgs) => {
        this.assertWritable()
        const index = rows().findIndex(r => matches(r, withoutRevision(args?.where)))
        if (index < 0) throw new Error(`Row not found (${JSON.stringify(args?.where)})`)
        const previous = rows().map(row => ({ ...row }))
        const expectedRevision = args?.where?.revision
        if (expectedRevision !== undefined && rows()[index].revision !== expectedRevision) {
          throw this.storeError('REVISION_CONFLICT', `行 ${rows()[index].id} 版本冲突`)
        }
        const [removed] = rows().splice(index, 1)
        flush(previous)
        return removed
      },
      deleteMany: (args?: { where?: Where }) => {
        this.assertWritable()
        const previous = rows().map(row => ({ ...row }))
        const kept = rows().filter(r => !matches(r, args?.where))
        const count = rows().length - kept.length
        this.data.set(name, kept)
        flush(previous)
        return { count }
      },
      upsert: (args?: { where: Where; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        this.assertWritable()
        const existing = rows().find(r => matches(r, withoutRevision(args?.where)))
        const previous = rows().map(row => ({ ...row }))
        if (existing) {
          const expectedRevision = args?.where?.revision
          if (expectedRevision !== undefined && existing.revision !== expectedRevision) throw this.storeError('REVISION_CONFLICT', `行 ${existing.id} 版本冲突`)
          applyUpdate(existing, args?.update ?? {}, name)
          if (args?.update.revision === undefined) existing.revision = Number(existing.revision ?? 0) + 1
          flush(previous)
          return existing
        }
        const row = { ...rowData(name, args?.create ?? {}), id: (args?.create.id as string) || genId(name) } as Row
        rows().push(row)
        flush(previous)
        return row
      },
    }
  }

  /** Function transaction: run against copied collections, persist back on success. */
  $transaction<T>(fn: (tx: DatabaseService) => Promise<T> | T, _opts?: unknown): Promise<T>
  /** Array transaction: apply each operation sequentially against one snapshot. */
  $transaction<T>(operations: Promise<T>[]): Promise<T[]>
  $transaction<T>(arg: ((tx: DatabaseService) => Promise<T> | T) | Promise<T>[], _opts?: unknown): Promise<T | T[]> {
    const execute = async () => {
      this.assertWritable()
      const baseline = new Map<string, Row[]>()
      const snapshot = new Map<string, Row[]>()
      for (const [k, v] of this.data) snapshot.set(k, v.map(row => ({ ...row })))
      for (const [k, v] of snapshot) baseline.set(k, v.map(row => ({ ...row })))
      const tx = new DatabaseService({ root: this.root, transaction: true, data: snapshot, files: this.files })
      const commit = () => {
        this.assertWritable()
        const next = new Map<string, Row[]>()
        for (const [name, current] of this.data) next.set(name, current.map(row => ({ ...row })))
        for (const name of MODEL_NAMES) {
          const before = JSON.stringify(baseline.get(name) ?? [])
          const changed = JSON.stringify(snapshot.get(name) ?? []) !== before
          if (!changed) continue
          const current = JSON.stringify(this.data.get(name) ?? [])
          if (current !== before) {
            throw this.storeError('REVISION_CONFLICT', `事务提交时 ${name} 集合已被其他写入修改`)
          }
          next.set(name, (snapshot.get(name) ?? []).map(row => ({ ...row })))
        }
        this.persistCollections(next, this.data)
        for (const [k, v] of next) this.data.set(k, v)
      }
      if (typeof arg === 'function') {
        const result = await (arg as (tx: DatabaseService) => Promise<T> | T)(tx)
        commit()
        return result
      }
      const results: T[] = []
      for (const op of arg as Promise<T>[]) results.push(await op)
      commit()
      return results
    }
    const previous = this.writeTail
    let release!: () => void
    this.writeTail = new Promise<void>(resolve => { release = resolve })
    return previous.then(execute).finally(release) as Promise<T | T[]>
  }

  /** No-op row-lock placeholder; single-process file store has no lock semantics. */
  async $queryRaw(_strings?: TemplateStringsArray, ..._values: unknown[]): Promise<unknown[]> { return [] }
  async $disconnect(): Promise<void> {}
}

@Global()
@Module({
  providers: [{ provide: DatabaseService, useFactory: () => new DatabaseService() }],
  exports: [DatabaseService],
})
export class DatabaseModule {}
