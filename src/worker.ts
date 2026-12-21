import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

async function bootstrapWorker() {
  const app = await NestFactory.createApplicationContext(AppModule);
  app.enableShutdownHooks();

  console.log('[Worker] WhatsApp Engine worker context initialized');
}

bootstrapWorker().catch((err) => {
  console.error('[Worker] Failed to start:', err);
  process.exit(1);
});
