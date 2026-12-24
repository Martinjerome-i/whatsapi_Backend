import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { StructuredLogger } from './common/observability/structured-logger.js';

process.env.APP_RUNTIME_MODE = 'worker';
process.env.IS_WORKER_RUNTIME = 'true';

async function bootstrapWorker() {
  const logger = new Logger('Worker');
  const { AppModule } = await import('./app.module.js');
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: new StructuredLogger('worker'),
  });
  app.enableShutdownHooks();
  await app.init();

  const shutdown = async (signal: string) => {
    logger.log(`Received ${signal}; draining worker...`);
    await app.close();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  logger.log('Standalone worker runtime initialized');
}

bootstrapWorker().catch((err) => {
  console.error('[Worker] Failed to start:', err);
  process.exit(1);
});
