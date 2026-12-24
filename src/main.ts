import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { configureApp } from './app.setup.js';
import { StructuredLogger } from './common/observability/structured-logger.js';

// Single-process Render Web Service: run API + background worker in one process.
process.env.APP_RUNTIME_MODE = 'combined';
process.env.IS_WORKER_RUNTIME = 'true';

async function bootstrap() {
  const { AppModule } = await import('./app.module.js');
  const trustProxy = process.env.TRUST_PROXY === 'true';
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      logger: {
        redact: [
          'req.headers.authorization',
          'req.headers.cookie',
          'res.headers["set-cookie"]',
          'req.body.password',
          'req.body.currentPassword',
          'req.body.newPassword',
          'req.body.token',
          'req.body.refreshToken',
        ],
      },
      trustProxy,
      bodyLimit: 1048576,
      requestTimeout: 30000,
    }),
    {
      logger: new StructuredLogger('combined'),
    },
  );

  await configureApp(app);

  const configService = app.get(ConfigService);
  const port = configService.get<number>('PORT', 4000);
  const host = configService.get<string>('HOST', '0.0.0.0');

  await app.listen(port, host);
  console.log(`[API+Worker] Fastify server listening on http://${host}:${port}`);
}

bootstrap().catch((err) => {
  console.error('[API+Worker] Failed to start:', err);
  process.exit(1);
});
