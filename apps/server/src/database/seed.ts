import { GUEST_PERMISSIONS, PERMISSIONS } from '../common/permissions'
import { hashPassword, validatePassword } from '../common/security'
import type { DatabaseService } from './database.service'

/**
 * First-run seed for the local-file store. Mirrors the former Prisma seed
 * (prisma/seed.ts) using only the file-store facade's flat collection methods,
 * because the file store has no relational "nested create" semantics: roles,
 * role permissions, pipelines and their stages / quality gates are written as
 * plain rows in their own collections. It is a no-op once an administrator
 * already exists, so restarts never duplicate or overwrite data.
 */
export async function seedIfEmpty(db: DatabaseService): Promise<void> {
  const username = process.env.INITIAL_ADMIN_USERNAME || 'alex'
  if (!/^[a-zA-Z0-9_.-]{3,100}$/.test(username)) throw new Error('Invalid initial administrator username')
  const existing = await db.user.findUnique({ where: { username } })
  if (existing) return
  const password = process.env.INITIAL_ADMIN_PASSWORD
  validatePassword(password)

  for (const id of PERMISSIONS) {
    await db.permission.upsert({ where: { id }, create: { id, description: id }, update: {} })
  }
  const admin = await db.role.upsert({ where: { name: 'ADMIN' }, create: { name: 'ADMIN', builtIn: true, description: '系统管理员' }, update: {} })
  const guest = await db.role.upsert({ where: { name: 'GUEST' }, create: { name: 'GUEST', builtIn: true, description: '只读访客（仅公开资源与本人资源）' }, update: {} })

  await db.rolePermission.deleteMany({ where: { roleId: guest.id } })
  for (const permissionId of GUEST_PERMISSIONS) {
    await db.rolePermission.upsert({
      where: { roleId_permissionId: { roleId: guest.id, permissionId } },
      create: { roleId: guest.id, permissionId }, update: {},
    })
  }
  for (const permissionId of PERMISSIONS) {
    await db.rolePermission.upsert({
      where: { roleId_permissionId: { roleId: admin.id, permissionId } },
      create: { roleId: admin.id, permissionId }, update: {},
    })
  }

  await db.user.upsert({
    where: { username },
    create: { username, roleId: admin.id, passwordHash: hashPassword(password), forceChangePassword: true },
    update: {},
  })

  const pipeline = await db.pipeline.upsert({
    where: { id: 'single-generation' }, update: {},
    create: { id: 'single-generation', name: '单阶段真实生成', kind: 'video' },
  })
  const stage = await db.stage.upsert({
    where: { id: 'single-generation-stage' }, update: {},
    create: { id: 'single-generation-stage', pipelineId: pipeline.id, key: 'GENERATE', name: '真实生成', workflowKind: 'image' },
  })
  await db.qualityGate.upsert({
    where: { stageId: stage.id }, update: {},
    create: { stageId: stage.id, threshold: 80, enabled: false, criteria: [] },
  })
}