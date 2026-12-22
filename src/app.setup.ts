import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyHelmet from '@fastify/helmet';
import fastifyMultipart from '@fastify/multipart';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter.js';
import {
  requestContextStorage,
  sanitizeCorrelationId,
} from './common/observability/request-context.js';
import { MetricsService } from './modules/health/metrics.service.js';

type FastifyPlugin = Parameters<NestFastifyApplication['register']>[0];

export async function configureApp(app: NestFastifyApplication): Promise<void> {
  const configService = app.get(ConfigService);

  await app.register(fastifyHelmet as unknown as FastifyPlugin);
  await app.register(fastifyCookie as unknown as FastifyPlugin);
  await app.register(fastifyMultipart as unknown as FastifyPlugin, {
    limits: {
      fileSize: configService.get<number>('MEDIA_MAX_SIZE_BYTES', 16_777_216),
      files: 1,
    },
  });

  const rawOrigins =
    configService.get<string>('CORS_ALLOWED_ORIGINS') ||
    configService.get<string>('FRONTEND_URL', 'http://localhost:3000');
  const allowedOrigins = new Set(
    rawOrigins
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  );

  await app.register(fastifyCors as unknown as FastifyPlugin, {
    credentials: true,
    origin: (origin: string | undefined, callback: (err: Error | null, allow: boolean) => void) => {
      if (!origin || allowedOrigins.has(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
  });

  app.enableShutdownHooks();

  const fastify = app.getHttpAdapter().getInstance();
  const metricsService = app.get(MetricsService);

  fastify.addHook('onRequest', (request, reply, done) => {
    const rawId = request.headers['x-request-id'] ?? request.headers['x-correlation-id'];
    const correlationId = sanitizeCorrelationId(rawId);
    (request as typeof request & { correlationId?: string; startTimeNs?: bigint }).correlationId =
      correlationId;
    (request as typeof request & { startTimeNs?: bigint }).startTimeNs = process.hrtime.bigint();
    void reply.header('X-Request-Id', correlationId);
    requestContextStorage.run({ correlationId }, () => done());
  });

  fastify.addHook('onResponse', (request, reply, done) => {
    const startNs = (request as typeof request & { startTimeNs?: bigint }).startTimeNs;
    const durationMs = startNs ? Number(process.hrtime.bigint() - startNs) / 1_000_000 : 0;
    metricsService.recordHttpRequest(request.method, reply.statusCode, durationMs);
    done();
  });

  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
}
