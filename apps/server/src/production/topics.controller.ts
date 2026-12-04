import { BadRequestException, Body, Controller, Get, Inject, Param, Post, Req } from '@nestjs/common'
import { objectBody, text } from '../common/input'
import { RequirePermission, type RequestUser } from '../common/permissions'
import { TopicsService } from './topics.service'

type R = { user: RequestUser }
@Controller('api/production/topics')
export class TopicsController {
  constructor(@Inject(TopicsService) private readonly topics: TopicsService) {}

  @Post('datasets') @RequirePermission('tasks.create')
  collect(@Req() req: R, @Body() input: unknown) {
    const { categoryId } = objectBody(input, ['categoryId'])
    return this.topics.collect(req.user.id, text(categoryId, 'categoryId', 191))
  }

  @Get('datasets/:id') @RequirePermission('tasks.read')
  dataset(@Req() req: R, @Param('id') id: string) { return this.topics.dataset(req.user.id, id) }

  @Post('selections') @RequirePermission('tasks.create')
  prepare(@Req() req: R, @Body() input: unknown) {
    const { datasetId, modelId } = objectBody(input, ['datasetId', 'modelId'])
    return this.topics.prepare(req.user.id, text(datasetId, 'datasetId', 191), text(modelId, 'modelId', 191))
  }

  @Get('selections/:id') @RequirePermission('tasks.read')
  selection(@Req() req: R, @Param('id') id: string) { return this.topics.selection(req.user.id, id) }

  @Post('selections/:id/analyze') @RequirePermission('tasks.update', 'executions.create')
  analyze(@Req() req: R, @Param('id') id: string, @Body() input: unknown) {
    const { recover } = objectBody(input ?? {}, ['recover'])
    if (recover !== undefined && typeof recover !== 'boolean') throw new BadRequestException('recover 必须为布尔值')
    return this.topics.analyze(req.user.id, id, recover === true)
  }

  @Post('selections/:id/confirm') @RequirePermission('tasks.update')
  confirm(@Req() req: R, @Param('id') id: string, @Body() input: unknown) {
    const { candidateId } = objectBody(input, ['candidateId'])
    return this.topics.confirm(req.user.id, id, text(candidateId, 'candidateId', 191))
  }
}
