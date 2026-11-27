import { GUEST_PERMISSIONS, PERMISSIONS } from '../common/permissions'
import { hashPassword, validatePassword } from '../common/security'
import type { DatabaseService } from './database.service'

/**
 * Seed for the local-file store. The configured administrator is reconciled on
 * every start so that `.env`'s INITIAL_ADMIN_USERNAME / INITIAL_ADMIN_PASSWORD
 * are always authoritative for the super-admin login: the role is ADMIN (full
 * permissions), the password hash is kept in sync with the env value, and
 * forceChangePassword stays false so the admin logs straight in without a
 * forced password change. Other roles, permissions, pipelines and quality
 * gates are written as plain rows in their own collections.
 */
export async function seedIfEmpty(db: DatabaseService): Promise<void> {
  const username = process.env.INITIAL_ADMIN_USERNAME || 'alex'
  if (!/^[a-zA-Z0-9_.-]{3,100}$/.test(username)) throw new Error('Invalid initial administrator username')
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

  // Reconcile the super-admin on every start: the env username is promoted to
  // ADMIN and the password hash is refreshed so .env changes take effect.
  await db.user.upsert({
    where: { username },
    create: { username, roleId: admin.id, passwordHash: hashPassword(password), forceChangePassword: false, enabled: true },
    update: { roleId: admin.id, passwordHash: hashPassword(password), forceChangePassword: false, enabled: true },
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