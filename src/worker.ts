import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { StructuredLogger } from './common/observability/structured-logger.js';
import { EmailService } from './modules/email/email.service.js';
import { MetricsService } from './modules/health/metrics.service.js';
import { WorkerHeartbeatService } from './modules/health/worker-heartbeat.service.js';
import { WhatsAppMessageRecoveryService } from './modules/whatsapp/whatsapp-message-recovery.service.js';

process.env.IS_WORKER_RUNTIME = 'true';

async function bootstrapWorker() {
  const logger = new Logger('Worker');
  const { AppModule } = await import('./app.module.js');
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: new StructuredLogger('worker'),
  });
  app.enableShutdownHooks();

  const configService = app.get(ConfigService);
  const emailService = app.get(EmailService);
  const heartbeatService = app.get(WorkerHeartbeatService);
  const metricsService = app.get(MetricsService);
  const waMessageRecoveryService = app.get(WhatsAppMessageRecoveryService);

  const pollIntervalMs = configService.get<number>('EMAIL_OUTBOX_POLL_INTERVAL_MS', 15000);
  const waPollIntervalMs = configService.get<number>('WA_OUTBOX_POLL_INTERVAL_MS', 15000);
  const heartbeatIntervalMs = configService.get<number>('WORKER_HEARTBEAT_INTERVAL_MS', 15000);

  let activeBatch: Promise<unknown> | null = null;
  let activeWaRecovery: Promise<unknown> | null = null;
  let pollTimer: NodeJS.Timeout | null = null;
  let waPollTimer: NodeJS.Timeout | null = null;
  let hbTimer: NodeJS.Timeout | null = null;

  const runWaRecovery = async () => {
    if (activeWaRecovery) return;
    activeWaRecovery = waMessageRecoveryService.recoverPendingMessages().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : 'WA message recovery error';
      logger.warn(`WA message recovery poll failed: ${msg}`);
    });
    try {
      await activeWaRecovery;
    } finally {
      activeWaRecovery = null;
    }
  };

  const runPoll = async () => {
    if (activeBatch) return;
    activeBatch = (async () => {
      const res = await emailService.processOutboxBatch();
      if (res.processed > 0) {
        metricsService.recordEmailBatch(res.processed, res.sent, res.failed);
      }
    })().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : 'Outbox poll error';
      logger.warn(`Outbox poll failed: ${msg}`);
    });
    try {
      await activeBatch;
    } finally {
      activeBatch = null;
    }
  };

  await heartbeatService.recordHeartbeat('running');

  hbTimer = setInterval(() => {
    void heartbeatService.recordHeartbeat('running');
  }, heartbeatIntervalMs);

  pollTimer = setInterval(() => {
    void runPoll();
  }, pollIntervalMs);

  waPollTimer = setInterval(() => {
    void runWaRecovery();
  }, waPollIntervalMs);

  const shutdown = async (signal: string) => {
    logger.log(`Received ${signal}; draining worker...`);
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (waPollTimer) {
      clearInterval(waPollTimer);
      waPollTimer = null;
    }
    if (hbTimer) {
      clearInterval(hbTimer);
      hbTimer = null;
    }
    await heartbeatService.recordHeartbeat('stopping');
    if (activeBatch) {
      await activeBatch;
    }
    if (activeWaRecovery) {
      await activeWaRecovery;
    }
    await heartbeatService.recordHeartbeat('stopped');
    await app.close();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  logger.log(
    `Worker initialized [instanceId=${heartbeatService.workerInstanceId}, poll=${pollIntervalMs}ms, heartbeat=${heartbeatIntervalMs}ms]`,
  );
}

bootstrapWorker().catch((err) => {
  console.error('[Worker] Failed to start:', err);
  process.exit(1);
});
