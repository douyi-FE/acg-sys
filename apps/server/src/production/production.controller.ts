import { BadRequestException, Body, Controller, Get, Param, Patch, Post, Req } from '@nestjs/common'
import type { Request } from 'express'
import { RequirePermission, type RequestUser } from '../common/permissions'
import { objectBody, number, text } from '../common/input'
import { ProductionOrchestrator } from './production.orchestrator'

type R = Request & { user: RequestUser }

@Controller('api/production')
export class ProductionController {
  constructor(private readonly orchestrator: ProductionOrchestrator) {}

  @Post('tasks')
  @RequirePermission('tasks.create')
  createTask(@Req() req: R, @Body() input: unknown) {
    const body = objectBody(input, ['title', 'role', 'kind', 'parentTaskId', 'stageKey', 'request'])
    const role = text(body.role, 'role')
    if (!['batch', 'article', 'image'].includes(role)) throw new BadRequestException('V2 任务角色无效')
    return this.orchestrator.createTask({
      userId: req.user.id,
      title: text(body.title, 'title'),
      role: role as 'batch' | 'article' | 'image',
      kind: body.kind === undefined ? undefined : text(body.kind, 'kind'),
      parentTaskId: body.parentTaskId === undefined ? null : text(body.parentTaskId, 'parentTaskId'),
      stageKey: body.stageKey === undefined ? null : text(body.stageKey, 'stageKey'),
      request: body.request && typeof body.request === 'object' && !Array.isArray(body.request) ? body.request as Record<string, unknown> : {},
    })
  }

  @Post('tasks/:id/retry')
  @RequirePermission('tasks.update')
  retryTask(@Req() req: R, @Param('id') id: string, @Body() input: unknown) {
    const { revision } = objectBody(input, ['revision'])
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
      throw new BadRequestException('revision 必须是非负安全整数')
    }
    return this.orchestrator.retryTask(id, revision, req.user.id)
  }

  @Post('articles')
  @RequirePermission('tasks.create')
  createArticle(@Req() req: R, @Body() input: unknown) {
    const body = objectBody(input, [
      'batchTaskId', 'articleTaskId', 'title', 'summary', 'categorySnapshot', 'seriesId',
      'originalMarkdown',
    ])
    return this.orchestrator.createArticle(body, req.user.id, req.user.permissions.includes('tasks.manage'))
  }

  @Get('articles')
  @RequirePermission('tasks.read')
  listArticles(@Req() req: R) {
    return this.orchestrator.listArticles(req.user.id, req.user.permissions.includes('tasks.manage'))
  }

  @Get('articles/:id')
  @RequirePermission('tasks.read')
  getArticle(@Req() req: R, @Param('id') id: string) {
    return this.orchestrator.getArticle(id, req.user.id, req.user.permissions.includes('tasks.manage'))
  }

  @Patch('articles/:id')
  @RequirePermission('tasks.update')
  updateArticle(@Req() req: R, @Param('id') id: string, @Body() input: unknown) {
    const body = objectBody(input, ['revision', 'title', 'summary', 'categorySnapshot', 'seriesId', 'originalMarkdown'])
    const { revision, ...data } = body
    return this.orchestrator.updateArticle(id, number(revision, 0, Number.MAX_SAFE_INTEGER), data, req.user.id, req.user.permissions.includes('tasks.manage'))
  }

  @Post('image-plans')
  @RequirePermission('tasks.create')
  createImagePlan(@Req() req: R, @Body() input: unknown) {
    return this.orchestrator.createImagePlan(objectBody(input, [
      'articleId', 'imageId', 'placeholderId', 'paragraphId', 'position', 'prompt',
      'modelName', 'providerName', 'width', 'height', 'aspectRatio',
    ]), req.user.id, req.user.permissions.includes('tasks.manage'))
  }

  @Get('articles/:articleId/image-plans')
  @RequirePermission('tasks.read')
  listImagePlans(@Req() req: R, @Param('articleId') articleId: string) {
    return this.orchestrator.listImagePlans(articleId, req.user.id, req.user.permissions.includes('tasks.manage'))
  }

  @Post('articles/:id/review')
  @RequirePermission('tasks.update')
  reviewArticle(@Req() req: R, @Param('id') id: string, @Body() input: unknown) {
    const body = objectBody(input, ['revision', 'reviewStatus'])
    return this.orchestrator.reviewArticle(id, number(body.revision, 0, Number.MAX_SAFE_INTEGER),
      body.reviewStatus, req.user.id, req.user.permissions.includes('tasks.manage'))
  }

  @Post('image-plans/:id/adopt')
  @RequirePermission('tasks.update', 'assets.read')
  adoptImagePlan(@Req() req: R, @Param('id') id: string, @Body() input: unknown) {
    const body = objectBody(input, ['revision', 'articleRevision'])
    return this.orchestrator.adoptImagePlan(id, number(body.revision, 0, Number.MAX_SAFE_INTEGER), number(body.articleRevision, 0, Number.MAX_SAFE_INTEGER),
      req.user.id, req.user.permissions.includes('tasks.manage'), req.user.permissions.includes('assets.manage'))
  }

  @Patch('image-plans/:id')
  @RequirePermission('tasks.update', 'assets.read')
  updateImagePlan(@Req() req: R, @Param('id') id: string, @Body() input: unknown) {
    const { revision, ...data } = objectBody(input, ['revision', 'prompt', 'assetId', 'assetRevision'])
    return this.orchestrator.updateImagePlan(id, number(revision, 0, Number.MAX_SAFE_INTEGER),
      data, req.user.id, req.user.permissions.includes('tasks.manage'), req.user.permissions.includes('assets.manage'))
  }

  @Post('image-plans/:id/review')
  @RequirePermission('tasks.update', 'assets.read')
  reviewImagePlan(@Req() req: R, @Param('id') id: string, @Body() input: unknown) {
    const body = objectBody(input, ['revision', 'reviewStatus'])
    return this.orchestrator.reviewImagePlan(id, number(body.revision, 0, Number.MAX_SAFE_INTEGER),
      body.reviewStatus, req.user.id, req.user.permissions.includes('tasks.manage'), req.user.permissions.includes('assets.manage'))
  }
}
