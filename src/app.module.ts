import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { validateEnv } from './config/env.validation.js';
import { ApiTokensModule } from './modules/api-tokens/api-tokens.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { CrmModule } from './modules/crm/crm.module.js';
import { JwtAuthGuard } from './modules/auth/guards/jwt-auth.guard.js';
import { EmailModule } from './modules/email/email.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { WorkerRuntimeService } from './modules/health/worker-runtime.service.js';
import { RateLimitGuard } from './modules/rate-limit/rate-limit.guard.js';
import { RateLimitModule } from './modules/rate-limit/rate-limit.module.js';
import { RedisModule } from './modules/redis/redis.module.js';
import { TenantsModule } from './modules/tenants/tenants.module.js';
import { UsersModule } from './modules/users/users.module.js';
import { WebhooksModule } from './modules/webhooks/webhooks.module.js';
import { WhatsAppModule } from './modules/whatsapp/whatsapp.module.js';
import { PrismaModule } from './prisma/prisma.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnv,
    }),
    PrismaModule,
    RedisModule.forRoot(),
    RateLimitModule,
    HealthModule,
    EmailModule.forRoot(),
    AuthModule,
    UsersModule,
    TenantsModule,
    WebhooksModule.forRoot(),
    WhatsAppModule.forRoot(),
    ApiTokensModule,
    CrmModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    {
      provide: APP_GUARD,
      useClass: RateLimitGuard,
    },
    ...(process.env.IS_WORKER_RUNTIME === 'true' ? [WorkerRuntimeService] : []),
  ],
})
export class AppModule {}
