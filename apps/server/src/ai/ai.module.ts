import { Module } from '@nestjs/common'
import { AiService } from './ai.service'
import { AssetController, ComfyUiController, LlmController, TaskEventsController } from './ai.controller'
import { DatabaseModule } from '../database/database.service'
import { ImageAssetImporter } from '../assets/image-import.service'

@Module({
  imports: [DatabaseModule],
  controllers: [ComfyUiController, LlmController, TaskEventsController, AssetController],
  providers: [AiService, ImageAssetImporter],
  exports: [AiService, ImageAssetImporter],
})
export class AiModule {}
export { AiModule as AIModule }
