import { Module } from '@nestjs/common';
import { ApiTokenController } from './api-token.controller.js';
import { ApiTokenService } from './api-token.service.js';
import { GatewayController } from './gateway.controller.js';
import { ApiTokenGuard } from './guards/api-token.guard.js';

@Module({
  controllers: [ApiTokenController, GatewayController],
  providers: [ApiTokenService, ApiTokenGuard],
  exports: [ApiTokenService, ApiTokenGuard],
})
export class ApiTokensModule {}
