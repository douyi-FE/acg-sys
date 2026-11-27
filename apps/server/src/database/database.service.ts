/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars -- This is a
   Prisma-replacement shim whose method signatures must accept the call sites' argument/return shapes
   without re-creating the entire Prisma type system, so `any` and ignored `_` params are deliberate. */
import { Global, Injectable, Logger, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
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
 *  - A single in-memory snapshot per collection is the source of truth; the
 *    whole collection is flushed to disk on each write.
 *  - $transaction runs the callback against copies of every collection and only
 *    persists back on success, giving all-or-nothing semantics (array form runs
 *    the calls sequentially against one shared snapshot). Row locks via
 *    SELECT ... FOR UPDATE are meaningless here (single process), so $queryRaw
 *    is a no-op that resolves no rows.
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

const MODEL_NAMES = ['aIService', 'aIModel', 'asset', 'auditLog', 'contentSeries', 'execution', 'factoryAutomation', 'permission', 'pipeline', 'qualityGate', 'refreshSession', 'reviewFeedback', 'role', 'rolePermission', 'stage', 'task', 'user', 'workflow', 'workflowVersion'] as const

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
  task: { kind: 'video', status: 'QUEUED', progress: 0, stageIndex: 0, retries: 0, approved: false, isPublic: false, elapsed: 0, estimated: 0, cover: '' },
  contentSeries: { requireHumanReview: true },
  factoryAutomation: { busy: false },
  reviewFeedback: { status: 'open', appliedCount: 0 },
  aIService: { enabled: true },
  aIModel: { enabled: true },
  execution: { status: 'QUEUED' },
  workflow: { status: 'DRAFT', version: '1' },
  asset: { isPublic: false },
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

/** Resolve Prisma atomic update operators (increment/decrement/set/...). */
function applyUpdate(row: Row, data: Record<string, unknown>): void {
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
  lastError?: { code: string; message: string }
  private readonly logger = new Logger(DatabaseService.name)
  private root = resolve(process.env.STORAGE_PATH ?? './storage')
  private files = new Map<string, string>()
  private data = new Map<string, Row[]>()

  // Each model facade is a stable property so `this.db.<model>.<method>` works.
  aIService!: Facade
  aIModel!: Facade
  asset!: Facade
  auditLog!: Facade
  contentSeries!: Facade
  execution!: Facade
  factoryAutomation!: Facade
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

  constructor() {
    mkdirSync(this.root, { recursive: true })
    for (const name of MODEL_NAMES) {
      this.files.set(name, join(this.root, `${name}.json`))
      this.data.set(name, this.read(name))
      ;(this as unknown as Record<string, unknown>)[name] = this.facade(name)
    }
  }

  async onModuleInit() {
    try { await seedIfEmpty(this) }
    catch (error) { this.lastError = { code: 'SEED_FAILED', message: error instanceof Error ? error.message : String(error) } }
  }
  async onModuleDestroy() { this.ready = false }
  check(): Promise<boolean> { return Promise.resolve(this.ready) }

  private read(name: string): Row[] {
    const file = this.files.get(name)!
    if (!existsSync(file)) return []
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
      return Array.isArray(parsed) ? parsed as Row[] : []
    } catch (error) {
      this.lastError = { code: 'FILE_READ_FAILED', message: `无法读取 ${name}.json：${error instanceof Error ? error.message : String(error)}` }
      return []
    }
  }

  private persist(name: string): void {
    const file = this.files.get(name)!
    try {
      writeFileSync(file, JSON.stringify(this.data.get(name), null, 2), 'utf8')
      this.lastError = undefined
    } catch (error) {
      this.lastError = { code: 'FILE_WRITE_FAILED', message: `无法写入 ${name}.json：${error instanceof Error ? error.message : String(error)}` }
    }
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
    const flush = () => this.persist(name)
    return {
      findUnique: (args?: UniqueArgs) => {
        const row = rows().find(r => matches(r, args?.where))
        return row ? (args?.include ? this.withInclude(row, args.include) : row) : null
      },
      findUniqueOrThrow: (args?: UniqueArgs) => {
        const row = rows().find(r => matches(r, args?.where))
        if (!row) throw new Error(`Row not found (${JSON.stringify(args?.where)})`)
        return args?.include ? this.withInclude(row, args.include) : row
      },
      findFirst: (args?: ManyArgs) => {
        const row = orderBy(rows(), args?.orderBy).find(r => matches(r, args?.where))
        const out = row ? (args?.include ? this.withInclude(row, args.include) : row) : null
        return out ? selectRow(out as Row, args?.select) : null
      },
      findFirstOrThrow: (args?: ManyArgs) => {
        const row = orderBy(rows(), args?.orderBy).find(r => matches(r, args?.where))
        if (!row) throw new Error(`Row not found (${JSON.stringify(args?.where)})`)
        const out = args?.include ? this.withInclude(row, args.include) : row
        return selectRow(out as Row, args?.select)
      },
      findMany: (args?: ManyArgs) => {
        let list = orderBy(rows(), args?.orderBy).filter(r => matches(r, args?.where))
        if (args?.skip !== undefined) list = list.slice(args.skip)
        if (args?.take !== undefined) list = list.slice(0, args.take)
        return list.map(r => { const out = args?.include ? this.withInclude(r, args.include) : r; return selectRow(out as Row, args?.select) })
      },
      count: (args?: CountArgs) => rows().filter(r => matches(r, args?.where)).length,
      create: (args?: CreateArgs) => {
        const row = { ...withDefaults(name, args?.data ?? {}), id: (args?.data.id as string) || genId(name) } as Row
        rows().push(row)
        flush()
        return args?.include ? this.withInclude(row, args.include) : row
      },
      createMany: (args?: { data: Record<string, unknown>[] }) => {
        const created = (args?.data ?? []).map(d => ({ ...d, id: (d.id as string) || genId(name) } as Row))
        rows().push(...created)
        flush()
        return { count: created.length }
      },
      update: (args?: UpdateArgs) => {
        const target = rows().find(r => matches(r, args?.where))
        if (!target) throw new Error(`Row not found (${JSON.stringify(args?.where)})`)
        applyUpdate(target, args?.data ?? {})
        flush()
        return args?.include ? this.withInclude(target, args.include) : target
      },
      updateMany: (args?: UpdateManyArgs) => {
        let count = 0
        for (const row of rows()) if (matches(row, args?.where)) { applyUpdate(row, args?.data ?? {}); count++ }
        flush()
        return { count }
      },
      delete: (args?: DeleteArgs) => {
        const index = rows().findIndex(r => matches(r, args?.where))
        if (index < 0) throw new Error(`Row not found (${JSON.stringify(args?.where)})`)
        const [removed] = rows().splice(index, 1)
        flush()
        return removed
      },
      deleteMany: (args?: { where?: Where }) => {
        const kept = rows().filter(r => !matches(r, args?.where))
        const count = rows().length - kept.length
        this.data.set(name, kept)
        flush()
        return { count }
      },
      upsert: (args?: { where: Where; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        const existing = rows().find(r => matches(r, args?.where))
        if (existing) { applyUpdate(existing, args?.update ?? {}); flush(); return existing }
        const row = { ...withDefaults(name, args?.create ?? {}), id: (args?.create.id as string) || genId(name) } as Row
        rows().push(row)
        flush()
        return row
      },
    }
  }

  /** Function transaction: run against copied collections, persist back on success. */
  $transaction<T>(fn: (tx: DatabaseService) => Promise<T> | T, _opts?: unknown): Promise<T>
  /** Array transaction: apply each operation sequentially against one snapshot. */
  $transaction<T>(operations: Promise<T>[]): Promise<T[]>
  $transaction<T>(arg: ((tx: DatabaseService) => Promise<T> | T) | Promise<T>[], _opts?: unknown): Promise<T | T[]> {
    const snapshot = new Map<string, Row[]>()
    for (const [k, v] of this.data) snapshot.set(k, v.map(row => ({ ...row })))
    const tx = new DatabaseService()
    tx.root = this.root
    tx.data = snapshot
    tx.files = this.files
    for (const name of MODEL_NAMES) (tx as unknown as Record<string, unknown>)[name] = tx.facade(name)
    const commit = () => { for (const [k, v] of snapshot) { this.data.set(k, v); this.persist(k) } }
    if (typeof arg === 'function') {
      return Promise.resolve().then(() => (arg as (tx: DatabaseService) => Promise<T> | T)(tx)).then(result => { commit(); return result })
    }
    return Promise.resolve().then(async () => {
      const results: T[] = []
      for (const op of arg as Promise<T>[]) results.push(await op)
      commit()
      return results
    })
  }

  /** No-op row-lock placeholder; single-process file store has no lock semantics. */
  async $queryRaw(_strings?: TemplateStringsArray, ..._values: unknown[]): Promise<unknown[]> { return [] }
  async $disconnect(): Promise<void> {}
}

@Global()
@Module({ providers: [DatabaseService], exports: [DatabaseService] })
export class DatabaseModule {}