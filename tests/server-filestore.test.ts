import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseService } from '../apps/server/src/database/database.service'
import { ProductionOrchestrator } from '../apps/server/src/production/production.orchestrator'

const roots: string[] = []
const makeRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'acg-filestore-'))
  roots.push(root)
  return root
}
const close = async (db: DatabaseService) => { await db.onModuleDestroy() }

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('FileStore durable writes and recovery', () => {
  it('writes a collection through a temporary file and reloads it', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    const created = db.task.create({ data: { id: 'task-1', title: 'one' } })
    expect(created.revision).toBe(0)
    await close(db)

    const reloaded = new DatabaseService({ root })
    expect(reloaded.task.findUnique({ where: { id: 'task-1' } }).title).toBe('one')
    expect(existsSync(join(root, 'task.json.tmp'))).toBe(false)
    await close(reloaded)
  })

  it('serializes concurrent cross-collection transactions', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    await Promise.all(Array.from({ length: 12 }, (_, index) => db.$transaction(async tx => {
      tx.task.create({ data: { id: `task-${index}`, title: `task-${index}` } })
      tx.execution.create({ data: { id: `execution-${index}`, taskId: `task-${index}`, provider: 'TEST' } })
    })))
    expect(db.task.count()).toBe(12)
    expect(db.execution.count()).toBe(12)
    await close(db)
  })

  it('rejects a transaction that overlaps a direct facade write', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    let release!: () => void
    const paused = new Promise<void>(resolve => { release = resolve })
    const transaction = db.$transaction(async tx => {
      tx.task.create({ data: { id: 'task-in-transaction', title: 'transaction' } })
      await paused
    })
    await Promise.resolve()
    db.task.create({ data: { id: 'task-direct', title: 'direct' } })
    release()
    await expect(transaction).rejects.toThrow(/事务提交时 task 集合已被其他写入修改/)
    expect(db.task.findUnique({ where: { id: 'task-direct' } })).not.toBeNull()
    expect(db.task.findUnique({ where: { id: 'task-in-transaction' } })).toBeNull()
    await close(db)
  })

  it('rejects a second process using the same storage directory', async () => {
    const root = makeRoot()
    const first = new DatabaseService({ root })
    expect(() => new DatabaseService({ root })).toThrow(/存储目录/)
    await close(first)
  })

  it('rolls back a PREPARED operation after a simulated interruption', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    db.task.create({ data: { id: 'task-1', title: 'before' } })
    await close(db)
    const path = join(root, 'task.json')
    const before = readFileSync(path, 'utf8')
    const after = JSON.stringify([{ id: 'task-1', revision: 0, title: 'after' }], null, 2)
    writeFileSync(path, after)
    writeFileSync(join(root, '.filestore-operations.json'), JSON.stringify([{
      id: 'operation-1',
      status: 'PREPARED',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      files: [{
        name: 'task',
        path,
        tempPath: `${path}.tmp.operation-1`,
        backupPath: `${path}.bak`,
        before,
        after,
        beforeHash: 'wrong',
        afterHash: 'also-wrong',
        progress: 'REPLACED',
      }],
    }]))

    const recovered = new DatabaseService({ root })
    expect(recovered.task.findUnique({ where: { id: 'task-1' } }).title).toBe('before')
    const journal = JSON.parse(readFileSync(join(root, '.filestore-operations.json'), 'utf8'))
    expect(journal.at(-1).status).toBe('ROLLED_BACK')
    await close(recovered)
  })

  it('marks a PREPARED operation committed when every target already has the after hash', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    db.task.create({ data: { id: 'task-1', title: 'before' } })
    await close(db)
    const path = join(root, 'task.json')
    const after = JSON.stringify([{ id: 'task-1', revision: 0, title: 'after' }], null, 2)
    writeFileSync(path, after)
    const crypto = await import('node:crypto')
    const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex')
    writeFileSync(join(root, '.filestore-operations.json'), JSON.stringify([{
      id: 'operation-2',
      status: 'PREPARED',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      files: [{
        name: 'task',
        path,
        tempPath: `${path}.tmp.operation-2`,
        backupPath: `${path}.bak`,
        before: '[]',
        after,
        beforeHash: hash('[]'),
        afterHash: hash(after),
        progress: 'REPLACED',
      }],
    }]))

    const recovered = new DatabaseService({ root })
    expect(recovered.task.findUnique({ where: { id: 'task-1' } }).title).toBe('after')
    const journal = JSON.parse(readFileSync(join(root, '.filestore-operations.json'), 'utf8'))
    expect(journal.at(-1).status).toBe('COMMITTED')
    await close(recovered)
  })

  it('recovers a multi-file replacement interrupted after the first rename', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root, faultInjection: { failAfterReplace: 1 } })
    await expect(db.$transaction(async tx => {
      tx.task.create({ data: { id: 'task-1', title: 'task' } })
      tx.execution.create({ data: { id: 'execution-1', taskId: 'task-1', provider: 'TEST' } })
    })).rejects.toThrow(/故障注入/)
    await close(db)

    const recovered = new DatabaseService({ root })
    expect(recovered.task.findUnique({ where: { id: 'task-1' } })).toBeNull()
    expect(recovered.execution.findUnique({ where: { id: 'execution-1' } })).toBeNull()
    await close(recovered)
  })

  it('replays a committed file replacement when the COMMITTED journal record failed', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root, faultInjection: { failJournalStatus: 'COMMITTED' } })
    expect(() => db.task.create({ data: { id: 'task-1', title: 'committed-on-disk' } })).toThrow(/UNKNOWN_OUTCOME|日志状态未知/)
    await close(db)

    const recovered = new DatabaseService({ root })
    expect(recovered.task.findUnique({ where: { id: 'task-1' } }).title).toBe('committed-on-disk')
    const journal = JSON.parse(readFileSync(join(root, '.filestore-operations.json'), 'utf8'))
    expect(journal.at(-1).status).toBe('COMMITTED')
    await close(recovered)
  })

  it('exposes the operation outcome when the final journal status is uncertain', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root, faultInjection: { failJournalStatus: 'COMMITTED' } })
    let error: unknown
    try {
      db.task.create({ data: { id: 'task-1', title: 'committed-on-disk' } })
    } catch (caught) {
      error = caught
    }
    expect((error as { code?: string }).code).toBe('UNKNOWN_OUTCOME')
    const journal = JSON.parse(readFileSync(join(root, '.filestore-operations.json'), 'utf8'))
    expect(db.getOperationOutcome(journal.at(-1).id)).toBe('PREPARED')
    await close(db)
  })

  it('refreshes transaction memory after an uncertain disk commit', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root, faultInjection: { failJournalStatus: 'COMMITTED' } })
    await expect(db.$transaction(async tx => {
      tx.task.create({ data: { id: 'task-1', title: 'committed-on-disk' } })
    })).rejects.toThrow(/日志状态未知/)
    expect(db.task.findUnique({ where: { id: 'task-1' } }).title).toBe('committed-on-disk')
    await close(db)
  })

  it('restores a damaged JSON file from its latest backup', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    db.task.create({ data: { id: 'task-1', title: 'safe' } })
    await close(db)
    const path = join(root, 'task.json')
    writeFileSync(`${path}.bak`, readFileSync(path, 'utf8'))
    writeFileSync(path, '{broken json')

    const recovered = new DatabaseService({ root })
    expect(recovered.task.findUnique({ where: { id: 'task-1' } }).title).toBe('safe')
    await close(recovered)
  })

  it('falls back to historical backups when the latest backup is damaged', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    db.task.create({ data: { id: 'task-1', title: 'v1' } })
    db.task.update({ where: { id: 'task-1' }, data: { title: 'v2' } })
    await close(db)
    const path = join(root, 'task.json')
    writeFileSync(`${path}.bak`, '{broken latest backup')
    writeFileSync(`${path}.bak.1`, JSON.stringify([{ id: 'task-1', revision: 0, title: 'v1' }], null, 2))
    writeFileSync(path, '{broken json')
    const recovered = new DatabaseService({ root })
    expect(recovered.task.findUnique({ where: { id: 'task-1' } }).title).toBe('v1')
    await close(recovered)
  })

  it('removes stale temporary files during recovery', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    db.task.create({ data: { id: 'task-1', title: 'safe' } })
    await close(db)
    writeFileSync(join(root, 'task.json.tmp.orphan'), '[]')
    const recovered = new DatabaseService({ root })
    expect(recovered.task.count()).toBe(1)
    expect(existsSync(join(root, 'task.json.tmp.orphan'))).toBe(false)
    await close(recovered)
  })

  it('propagates atomic replacement failures and leaves the in-memory row uncommitted', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    db.task.create({ data: { id: 'task-1', title: 'safe' } })
    rmSync(join(root, 'task.json'))
    mkdirSync(join(root, 'task.json'))
    expect(() => db.task.create({ data: { id: 'task-2', title: 'must fail' } })).toThrow(/无法提交 FileStore 操作/)
    expect(db.task.findUnique({ where: { id: 'task-2' } })).toBeNull()
    await close(db)
  })

  it('propagates write failures instead of returning a successful mutation', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    db.task.create({ data: { id: 'task-1', title: 'safe' } })
    rmSync(join(root, 'task.json'))
    mkdirSync(join(root, 'task.json'))
    expect(() => db.task.update({ where: { id: 'task-1' }, data: { title: 'must fail' } })).toThrow()
    await close(db)
  })

  it('rejects stale revisions and preserves the newer row', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    db.task.create({ data: { id: 'task-1', title: 'v1' } })
    db.task.update({ where: { id: 'task-1', revision: 0 }, data: { title: 'v2' } })
    expect(() => db.task.update({ where: { id: 'task-1', revision: 0 }, data: { title: 'stale' } })).toThrow(/版本冲突/)
    expect(db.task.findUnique({ where: { id: 'task-1' } }).title).toBe('v2')
    await close(db)
  })

  it('reports revision conflicts for bulk updates and deletes', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    db.task.create({ data: { id: 'task-1', title: 'v1' } })
    db.task.update({ where: { id: 'task-1', revision: 0 }, data: { title: 'v2' } })
    expect(() => db.task.updateMany({
      where: { id: 'task-1', revision: 0 }, data: { title: 'stale' },
    })).toThrow(/版本/)
    expect(() => db.task.delete({
      where: { id: 'task-1', revision: 0 },
    })).toThrow(/版本/)
    expect(db.task.findUnique({ where: { id: 'task-1' } }).title).toBe('v2')
    await close(db)
  })

  it('makes repeated idempotent upserts safe and keeps one row', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    db.task.upsert({ where: { id: 'task-1' }, create: { id: 'task-1', title: 'first' }, update: { title: 'updated' } })
    db.task.upsert({ where: { id: 'task-1' }, create: { id: 'task-1', title: 'duplicate' }, update: { title: 'updated' } })
    expect(db.task.count({ where: { id: 'task-1' } })).toBe(1)
    expect(db.task.findUnique({ where: { id: 'task-1' } }).title).toBe('updated')
    await close(db)
  })

  it('preserves existing query, defaults, update and transaction interfaces', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    await db.$transaction(async tx => {
      tx.task.create({ data: { id: 'task-1', title: 'one' } })
      tx.task.create({ data: { id: 'task-2', title: 'two' } })
    })
    expect(db.task.findMany({ orderBy: { title: 'asc' }, take: 1 })[0].title).toBe('one')
    expect(db.task.count({ where: { status: 'QUEUED' } })).toBe(2)
    expect(db.task.updateMany({ where: { status: 'QUEUED' }, data: { progress: 10 } }).count).toBe(2)
    expect(db.task.deleteMany({ where: { id: 'task-2' } }).count).toBe(1)
    await close(db)
  })

  it('reads legacy tasks as legacy without rewriting their stored shape', async () => {
    const root = makeRoot()
    writeFileSync(join(root, 'task.json'), JSON.stringify([{
      id: 'legacy-task', userId: 'user-1', title: 'legacy', kind: 'article',
      status: 'SUCCESS', progress: 100, stageIndex: 0, stages: [], request: {},
      script: '', previousScript: '', characters: [], shots: [], logs: [], retries: 0,
      approved: true, isPublic: false,
    }], null, 2))
    const db = new DatabaseService({ root })
    expect(db.task.findUnique({ where: { id: 'legacy-task' } }).productionRole).toBe('legacy')
    expect(readFileSync(join(root, 'task.json'), 'utf8')).not.toContain('productionRole')
    await close(db)
  })

  it('creates V2 parent and child tasks with a validated hierarchy', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    const orchestrator = new ProductionOrchestrator(db)
    const batch = await orchestrator.createTask({ userId: 'user-1', title: 'batch', role: 'batch' })
    const article = await orchestrator.createTask({
      userId: 'user-1', title: 'article', role: 'article', parentTaskId: batch.id,
    })
    expect(batch.productionRole).toBe('batch')
    expect(article.productionRole).toBe('article')
    expect(article.parentTaskId).toBe(batch.id)
    expect(article.rootTaskId).toBe(batch.id)
    await close(db)
  })

  it('rejects invalid V2 parent roles and cyclic parent references', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    const orchestrator = new ProductionOrchestrator(db)
    const batch = await orchestrator.createTask({ userId: 'user-1', title: 'batch', role: 'batch' })
    await expect(orchestrator.createTask({
      userId: 'user-1', title: 'image', role: 'image', parentTaskId: batch.id,
    })).rejects.toThrow(/角色/)
    db.task.update({ where: { id: batch.id }, data: { parentTaskId: batch.id } })
    await expect(orchestrator.createTask({
      userId: 'user-1', title: 'article', role: 'article', parentTaskId: batch.id,
    })).rejects.toThrow(/循环/)
    await close(db)
  })

  it('keeps article source and assembled markdown independent and versions source edits', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    const orchestrator = new ProductionOrchestrator(db)
    const batch = await orchestrator.createTask({ userId: 'user-1', title: 'batch', role: 'batch' })
    const task = await orchestrator.createTask({ userId: 'user-1', title: 'article', role: 'article', parentTaskId: batch.id })
    const article = await orchestrator.createArticle({
      batchTaskId: batch.id, articleTaskId: task.id, title: 'title',
      originalMarkdown: '# original', finalMarkdown: '# assembled',
    }, 'user-1', false)
    expect(article.originalMarkdown).not.toBe(article.finalMarkdown)
    const updated = await orchestrator.updateArticle(article.id, article.revision, {
      originalMarkdown: '# revised',
    }, 'user-1', false)
    expect(updated.originalMarkdown).toBe('# revised')
    expect(updated.finalMarkdown).toBe('# assembled')
    expect(updated.contentRevision).toBe(1)
    await close(db)
  })

  it('binds image plans to an article placeholder and survives restart', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    const orchestrator = new ProductionOrchestrator(db)
    const batch = await orchestrator.createTask({ userId: 'user-1', title: 'batch', role: 'batch' })
    const task = await orchestrator.createTask({ userId: 'user-1', title: 'article', role: 'article', parentTaskId: batch.id })
    const article = await orchestrator.createArticle({ batchTaskId: batch.id, articleTaskId: task.id, title: 'title' }, 'user-1', false)
    const plan = await orchestrator.createImagePlan({
      articleId: article.id, imageId: 'image-1', placeholderId: 'image-slot-1',
      paragraphId: 'paragraph-2', prompt: 'a test image',
    }, 'user-1', false)
    expect(orchestrator.listImagePlans(article.id, 'user-1', false)[0].placeholderId).toBe(plan.placeholderId)
    await close(db)
    const reloaded = new DatabaseService({ root })
    expect(reloaded.article.findUnique({ where: { id: article.id } }).title).toBe('title')
    expect(reloaded.imagePlan.findUnique({ where: { id: plan.id } }).articleId).toBe(article.id)
    await close(reloaded)
  })

  it('rolls back V2 task changes when one transaction operation fails', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    await expect(db.$transaction(async tx => {
      tx.task.create({ data: { id: 'v2-batch', productionRole: 'batch', title: 'batch' } })
      tx.article.create({ data: { id: 'bad-article', batchTaskId: 'v2-batch' } })
      throw new Error('abort')
    })).rejects.toThrow('abort')
    expect(db.task.findUnique({ where: { id: 'v2-batch' } })).toBeNull()
    expect(db.article.findUnique({ where: { id: 'bad-article' } })).toBeNull()
    await close(db)
  })

  it('requires the expected revision for V2 status transitions and keeps unknown outcomes explicit', async () => {
    const root = makeRoot()
    const db = new DatabaseService({ root })
    const orchestrator = new ProductionOrchestrator(db)
    const batch = await orchestrator.createTask({ userId: 'user-1', title: 'batch', role: 'batch' })
    const leaf = await orchestrator.createTask({ userId: 'user-1', title: 'article', role: 'article', parentTaskId: batch.id })
    const queued = await orchestrator.updateStatus(leaf.id, 0, 'UNKNOWN_OUTCOME', {
      code: 'SUBMIT_UNKNOWN', retrySafe: false,
    })
    expect(queued.status).toBe('UNKNOWN_OUTCOME')
    expect(queued.error.retrySafe).toBe(false)
    await expect(orchestrator.updateStatus(leaf.id, 0, 'FAILED')).rejects.toThrow(/版本/)
    await expect(orchestrator.updateStatus(leaf.id, queued.revision, 'RUNNING')).rejects.toThrow(/不允许/)
    const reconciled = await orchestrator.updateStatus(leaf.id, queued.revision, 'SUCCESS')
    expect(reconciled.status).toBe('SUCCESS')
    expect(db.task.findUnique({ where: { id: batch.id } }).status).toBe('SUCCESS')
    await close(db)
  })
})
