import { afterEach, expect, it, vi } from 'vitest'
import { existsSync, fsyncSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseService } from '../apps/server/src/database/database.service'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, fsyncSync: vi.fn(fs.fsyncSync) }
})

const stores: DatabaseService[] = []
const roots: string[] = []
function open(root: string, faultInjection?: { failAfterReplace: number }) {
  const db = new DatabaseService({ root, faultInjection })
  stores.push(db)
  return db
}
function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'production-journal-'))
  roots.push(root)
  return root
}
afterEach(async () => {
  vi.mocked(fsyncSync).mockReset()
  for (const db of stores.splice(0)) await db.onModuleDestroy()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function writePair(db: DatabaseService) {
  return db.$transaction(tx => {
    tx.contentSeries.create({ data: { id: 'series' } })
    tx.imagePlan.create({ data: { id: 'plan' } })
  })
}

it('rolls back a partially replaced V2 pair and keeps its outcome after archival', async () => {
  const root = tempRoot()
  const db = open(root, { failAfterReplace: 1 })
  const failure = await writePair(db).catch(error => error)
  expect(failure).toMatchObject({ code: 'FILE_WRITE_FAILED', operationId: expect.any(String) })
  expect(db.getOperationOutcome(failure.operationId)).toBe('PREPARED')
  expect(existsSync(join(root, 'contentSeries.json'))).toBe(true)
  expect(existsSync(join(root, 'imagePlan.json'))).toBe(false)
  expect(() => db.imagePlan.create({ data: { id: 'later' } })).toThrowError(
    expect.objectContaining({ code: 'RECOVERY_REQUIRED', operationId: failure.operationId }))
  await db.onModuleDestroy()

  const recovered = open(root)
  expect(recovered.contentSeries.count()).toBe(0)
  expect(recovered.imagePlan.count()).toBe(0)
  expect(recovered.getOperationOutcome(failure.operationId)).toBe('ROLLED_BACK')
  for (let i = 0; i < 25; i++) recovered.imagePlan.create({ data: { id: String(i) } })
  expect(readFileSync(join(root, '.filestore-operations.json'), 'utf8')).not.toContain(failure.operationId)
  expect(recovered.getOperationOutcome(failure.operationId)).toBe('ROLLED_BACK')
  expect(recovered.getOperationOutcome('absent')).toBeNull()
}, 30000)

it.each(['progress', 'commit'])('fails closed on a journal fsync error during %s after the last rename', async phase => {
  const root = tempRoot()
  const db = open(root)
  const journal = join(root, '.filestore-operations.json')
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  vi.mocked(fsyncSync).mockImplementation(fd => {
    if (existsSync(`${journal}.tmp`)) {
      const [entry] = JSON.parse(readFileSync(`${journal}.tmp`, 'utf8'))
      const finalProgress = entry.status === 'PREPARED' &&
        entry.files.every((file: { progress: string }) => file.progress === 'REPLACED')
      if (phase === 'progress' ? finalProgress : entry.status === 'COMMITTED') {
        // Exercise the actual fsync error path inside writeJournal, after serialization.
        return fs.fsyncSync(0x7fffffff)
      }
    }
    fs.fsyncSync(fd)
  })
  const failed = writePair(db)
  const callback = vi.fn()
  const queued = db.$transaction(callback)
  const error = await failed.catch(reason => reason)
  expect(error).toMatchObject({ code: 'UNKNOWN_OUTCOME', operationId: expect.any(String) })
  const blocked = { code: 'RECOVERY_REQUIRED', operationId: error.operationId }
  await expect(queued).rejects.toMatchObject(blocked)
  expect(callback).not.toHaveBeenCalled()
  expect(db.getOperationOutcome(error.operationId)).toBe('PREPARED')
  const before = readFileSync(journal, 'utf8')
  expect(() => db.contentSeries.delete({ where: { id: 'series' } })).toThrowError(expect.objectContaining(blocked))
  expect(readFileSync(journal, 'utf8')).toBe(before)
  expect(db.contentSeries.count()).toBe(1)
  vi.mocked(fsyncSync).mockImplementation(fs.fsyncSync)
  await db.onModuleDestroy()

  const recovered = open(root)
  expect(recovered.getOperationOutcome(error.operationId)).toBe('COMMITTED')
  expect(recovered.contentSeries.count()).toBe(1)
  expect(recovered.imagePlan.count()).toBe(1)
  recovered.contentSeries.update({ where: { id: 'series' }, data: { title: 'later' } })
  await recovered.onModuleDestroy()
  expect(open(root).contentSeries.findUnique({ where: { id: 'series' } }).title).toBe('later')
})
