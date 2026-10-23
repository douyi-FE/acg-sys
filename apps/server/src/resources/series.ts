import { BadRequestException, Body, Controller, Get, Param, Patch, Post, Req } from '@nestjs/common'
import { DatabaseService } from '../database/database.service'
import { RequirePermission, RequestUser } from '../common/permissions'
import { objectBody, text } from '../common/input'
import type { Prisma } from '@prisma/client'

function imageUrl(value: unknown, field: string): string | null | undefined {
  if (value === undefined || value === null) return value
  if (value === '') return null
  if (typeof value === 'string' && value.length <= 2048 && !Array.from(value).some(char => char <= ' ' || char === '\\')) {
    try {
      const url = new URL(value)
      if (/^https?:\/\//i.test(value) && ['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password) return value
    } catch { /* Invalid absolute URL. */ }
  }
  throw new BadRequestException(`${field} 必须为有效的 HTTP(S) 图片 URL（最多 2048 字，不含空格或账号密码）`)
}

export async function ownedSeries(db: Pick<Prisma.TransactionClient, 'contentSeries'>, userId: string, id: unknown) {
  const seriesId = text(id, 'seriesId', 191)
  const row = await db.contentSeries.findFirst({ where: { id: seriesId, userId } })
  if (!row) throw new BadRequestException('系列不存在或不属于当前用户')
  return row
}
export function contextForSeries(row: { name: string; description: string; style: string }) {
  return `系列：${row.name}\n主题背景：${row.description}\n统一风格：${row.style}`
}
@Controller('api/series')
export class SeriesController {
  constructor(private db: DatabaseService) {}
  @Get() @RequirePermission('tasks.read')
  list(@Req() req: { user: RequestUser }) {
    return this.db.contentSeries.findMany({ where: { userId: req.user.id }, orderBy: { updatedAt: 'desc' } })
  }
  private fields(input: unknown) {
    const body = objectBody(input, ['name', 'description', 'style', 'coverUrl', 'avatarUrl'])
    return {
      name: text(body.name, 'name', 100), description: text(body.description, 'description', 4000), style: text(body.style, 'style', 500),
      ...(body.coverUrl !== undefined ? { coverUrl: imageUrl(body.coverUrl, 'coverUrl') } : {}),
      ...(body.avatarUrl !== undefined ? { avatarUrl: imageUrl(body.avatarUrl, 'avatarUrl') } : {}),
    }
  }
  @Post() @RequirePermission('tasks.create')
  create(@Req() req: { user: RequestUser }, @Body() input: unknown) {
    const fields = this.fields(input)
    return this.db.$transaction(async tx => {
      const row = await tx.contentSeries.create({ data: { ...fields, userId: req.user.id } })
      await tx.auditLog.create({ data: { userId: req.user.id, action: 'series.create', targetId: row.id } })
      return row
    })
  }
  @Patch(':id') @RequirePermission('tasks.update')
  update(@Req() req: { user: RequestUser }, @Param('id') id: string, @Body() input: unknown) {
    const fields = this.fields(input)
    return this.db.$transaction(async tx => {
      await ownedSeries(tx, req.user.id, id)
      const row = await tx.contentSeries.update({ where: { id }, data: fields })
      await tx.auditLog.create({ data: { userId: req.user.id, action: 'series.update', targetId: id } })
      return row
    })
  }
}
