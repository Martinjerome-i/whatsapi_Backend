import { BullModule } from '@nestjs/bullmq';
import { DynamicModule, Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { buildRedisOptions } from './redis.config.js';
import { RedisService } from './redis.service.js';

@Global()
@Module({})
export class RedisModule {
  static forRoot(): DynamicModule {
    const queueEnabled =
      process.env.EMAIL_QUEUE_ENABLED === 'true' || process.env.WA_QUEUE_ENABLED === 'true';

    const imports = queueEnabled
      ? [
          BullModule.forRootAsync({
            inject: [ConfigService],
            useFactory: (configService: ConfigService) => ({
              connection: buildRedisOptions(configService),
            }),
          }),
        ]
      : [];

    return {
      module: RedisModule,
      imports,
      providers: [RedisService],
      exports: [RedisService, ...imports],
    };
  }
}
