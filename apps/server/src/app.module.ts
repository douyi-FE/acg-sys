import { Module } from '@nestjs/common'
import { FactoryAutomationController } from './automation/controller'
import { SeriesController } from './resources/series'
import { JwtModule } from '@nestjs/jwt'
import { APP_GUARD } from '@nestjs/core'
import { DatabaseModule } from './database/database.service'
import { AIModule } from './ai/ai.module'
import { AuthController } from './auth/auth.controller'
import { AuthGuard, PermissionGuard } from './auth/guards'
import { WorkspaceController, HealthController } from './workspace/workspace.controller'
import { TasksController, AssetsController, ExecutionsController, WorkflowsController, ProvidersController, ModelsController, PipelinesController, StagesController, QualityGatesController } from './resources/resource.controllers'
import { UsersController, RolesController, PermissionsController, AuditLogsController } from './admin/admin.controllers'
import { ProductionController } from './production/production.controller'
import { ProductionOrchestrator } from './production/production.orchestrator'
import { TopicsController } from './production/topics.controller'
import { TopicsService } from './production/topics.service'
import { ProductionTextCalls, TextCallsController } from './production/text-calls'
import { ArticleProduction, ArticleProductionController } from './production/article-production'

@Module({
  imports: [DatabaseModule, AIModule, JwtModule.registerAsync({ useFactory: () => {
    const secret = process.env.JWT_ACCESS_SECRET
    if (!secret || secret.length < 32) throw new Error('JWT_ACCESS_SECRET must be at least 32 characters')
    return { secret }
  } })],
  controllers: [FactoryAutomationController, SeriesController, AuthController, HealthController, WorkspaceController, TasksController, AssetsController, ExecutionsController, WorkflowsController, ProvidersController, ModelsController, PipelinesController, StagesController, QualityGatesController, UsersController, RolesController, PermissionsController, AuditLogsController, ProductionController, TopicsController, TextCallsController, ArticleProductionController],
  providers: [
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: PermissionGuard },
    ProductionOrchestrator,
    TopicsService, ProductionTextCalls, ArticleProduction,
  ],
})
export class AppModule {}
