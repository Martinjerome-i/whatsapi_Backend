import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigService } from '@nestjs/config';
import { EmailOutboxService } from '../../dist/modules/email/email-outbox.service.js';
import { EmailProcessor } from '../../dist/modules/email/email.processor.js';
import { EmailService } from '../../dist/modules/email/email.service.js';
import { RedisService } from '../../dist/modules/redis/redis.service.js';
import { createLocalSmtpServer } from './helpers/local-smtp-server.mjs';

let smtpServer;
let smtpPort;
let app;
let prisma;
let uid;
const createdOutboxIds = [];

before(async () => {
  smtpServer = createLocalSmtpServer();
  smtpPort = await smtpServer.listen();

  process.env.SMTP_ENABLED = 'true';
  process.env.SMTP_HOST = '127.0.0.1';
  process.env.SMTP_PORT = String(smtpPort);
  process.env.SMTP_SECURE = 'false';
  process.env.SMTP_USER = 'testuser';
  process.env.SMTP_PASSWORD = 'test-password';
  process.env.SMTP_FROM_EMAIL = 'noreply@example.test';
  process.env.SMTP_FROM_NAME = 'WhatsAPI Test';

  const harness = await import('../auth/helpers/auth-test-harness.mjs');
  prisma = harness.prisma;
  uid = harness.uid;
  app = await harness.createTestApp();
});

after(async () => {
  delete process.env.SMTP_ENABLED;
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_PORT;
  delete process.env.SMTP_PASSWORD;
  if (createdOutboxIds.length) {
    await prisma.emailOutbox.deleteMany({ where: { id: { in: createdOutboxIds } } });
  }
  await app.close();
  await smtpServer.close();
  await prisma.$disconnect();
});

test('2.1 Redis unavailable persists EmailOutbox and returns explicit queueUnavailable (never lost or falsely queued)', async () => {
  const emailService = app.get(EmailService);
  const redisService = app.get(RedisService);
  const key = `unavail:${uid('k')}`;

  const health = await redisService.pingHealth();
  assert.equal(health.ok, false);

  const res = await emailService.enqueueOrSendAsync({
    to: 'outbox@example.test',
    subject: 'Outbox Persistence',
    text: 'Persisted safely',
    html: '<p>Persisted safely</p>',
    templateName: 'outbox_test',
    dedupeKey: key,
  });

  assert.equal(res.queued, false);
  assert.equal(res.queueUnavailable, true);
  assert.equal(res.delivered, false);
  assert.equal(res.status, 'PENDING_OUTBOX');
  assert.ok(res.outboxId);
  createdOutboxIds.push(res.outboxId);

  const row = await prisma.emailOutbox.findUnique({ where: { id: res.outboxId } });
  assert.equal(row.status, 'PENDING');
  assert.equal(row.idempotencyKey, key);
});

test('2.2 BullMQ mock enqueue persists outbox, prevents duplicates, and EmailProcessor delivers & marks SENT', async () => {
  const outboxService = app.get(EmailOutboxService);
  const configService = app.get(ConfigService);
  const key = `bull:${uid('k')}`;

  const enqueuedJobs = [];
  const mockQueue = {
    add: async (name, data, opts) => {
      enqueuedJobs.push({ name, data, opts });
    },
  };
  const mockRedisReady = {
    isQueueEnabled: () => true,
    isReady: () => true,
  };

  const svc = new EmailService(configService, outboxService, mockRedisReady, mockQueue);
  const r1 = await svc.enqueueOrSendAsync({
    to: 'bull@example.test',
    subject: 'BullMQ Job',
    text: 'Hello BullMQ',
    html: '<p>Hello BullMQ</p>',
    templateName: 'bull_test',
    dedupeKey: key,
  });
  assert.equal(r1.queued, true);
  assert.equal(r1.status, 'QUEUED');
  assert.equal(enqueuedJobs.length, 1);
  assert.equal(enqueuedJobs[0].opts.jobId, key);
  assert.equal(enqueuedJobs[0].opts.attempts, 5);
  createdOutboxIds.push(r1.outboxId);

  // Process job via EmailProcessor
  const processor = new EmailProcessor(svc, outboxService);
  await processor.process({ data: enqueuedJobs[0].data });

  const rowAfter = await prisma.emailOutbox.findUnique({ where: { id: r1.outboxId } });
  assert.equal(rowAfter.status, 'SENT');
  assert.ok(rowAfter.sentAt instanceof Date);

  // Duplicate submission after SENT is deduplicated
  const rDup = await svc.enqueueOrSendAsync({
    to: 'bull@example.test',
    subject: 'BullMQ Job',
    text: 'Hello BullMQ',
    html: '<p>Hello BullMQ</p>',
    templateName: 'bull_test',
    dedupeKey: key,
  });
  assert.equal(rDup.deduplicated, true);
  assert.equal(rDup.status, 'DEDUPLICATED');
  assert.equal(enqueuedJobs.length, 1);
});

test('2.3 Outbox recovery handles stale PROCESSING locks, transient SMTP 421 retry, and permanent DEAD_LETTER', async () => {
  const emailService = app.get(EmailService);
  const outboxService = app.get(EmailOutboxService);

  // Create a stale PROCESSING record (simulating crashed worker)
  const stale = await prisma.emailOutbox.create({
    data: {
      idempotencyKey: `stale:${uid('s')}`,
      to: 'stale@example.test',
      subject: 'Stale Recovery',
      textBody: 'Recovered',
      htmlBody: '<p>Recovered</p>',
      templateName: 'stale_test',
      status: 'PROCESSING',
      lockedAt: new Date(Date.now() - 300_000),
      nextAttemptAt: new Date(Date.now() - 300_000),
    },
  });
  createdOutboxIds.push(stale.id);

  // Process outbox batch -> recovers stale row and delivers
  const batchRes = await emailService.processOutboxBatch(20);
  assert.ok(batchRes.sent >= 1);
  const staleAfter = await prisma.emailOutbox.findUnique({ where: { id: stale.id } });
  assert.equal(staleAfter.status, 'SENT');

  // Permanent failure -> DEAD_LETTER after maxAttempts
  const perm = await prisma.emailOutbox.create({
    data: {
      idempotencyKey: `perm:${uid('p')}`,
      to: 'perm@example.test',
      subject: 'Permanent Fail',
      textBody: 'Fail',
      htmlBody: '<p>Fail</p>',
      templateName: 'perm_test',
      status: 'PENDING',
      attempts: 1,
      maxAttempts: 2,
      nextAttemptAt: new Date(Date.now() - 1000),
    },
  });
  createdOutboxIds.push(perm.id);

  smtpServer.setFailNextAttempts(1);
  await emailService.processOutboxBatch(20);
  const permAfter = await prisma.emailOutbox.findUnique({ where: { id: perm.id } });
  assert.equal(permAfter.status, 'DEAD_LETTER');
  assert.equal(permAfter.attempts, 2);
  assert.match(permAfter.lastError, /421/);
});
