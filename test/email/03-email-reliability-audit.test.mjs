import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { UnrecoverableError } from 'bullmq';
import { classifySmtpError } from '../../dist/modules/email/smtp-error-classifier.js';
import { EmailOutboxService } from '../../dist/modules/email/email-outbox.service.js';
import { EmailProcessor } from '../../dist/modules/email/email.processor.js';
import { EmailService } from '../../dist/modules/email/email.service.js';
import { createLocalSmtpServer } from './helpers/local-smtp-server.mjs';

let smtpServer;
let smtpPort;
let app;
let prisma;
let uid;
const createdOutboxIds = [];
const createdUserIds = [];
const createdTenantIds = [];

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
  process.env.SMTP_TIMEOUT_MS = '1200';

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
  delete process.env.SMTP_TIMEOUT_MS;
  if (createdOutboxIds.length) {
    await prisma.emailOutbox.deleteMany({ where: { id: { in: createdOutboxIds } } });
  }
  if (createdUserIds.length || createdTenantIds.length) {
    const harness = await import('../auth/helpers/auth-test-harness.mjs');
    await harness.cleanupUsersByIds(createdUserIds, createdTenantIds);
  }
  await app.close();
  await smtpServer.close();
  await prisma.$disconnect();
});

test('3.1 SMTP error classifier distinguishes transient, permanent, and ambiguous timeout errors', () => {
  assert.equal(classifySmtpError({ responseCode: 421, message: '421 Try again' }).category, 'TRANSIENT');
  assert.equal(classifySmtpError({ responseCode: 450, message: '450 Mailbox busy' }).category, 'TRANSIENT');
  assert.equal(classifySmtpError({ responseCode: 451, message: '451 Local error' }).category, 'TRANSIENT');
  assert.equal(classifySmtpError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' }).category, 'TRANSIENT');
  assert.equal(classifySmtpError({ code: 'ETIMEDOUT', message: 'Connection timeout' }).category, 'TRANSIENT');

  assert.equal(classifySmtpError({ responseCode: 550, message: '550 No such user' }).category, 'PERMANENT');
  assert.equal(classifySmtpError({ responseCode: 535, code: 'EAUTH', message: '535 Invalid auth' }).category, 'PERMANENT');
  assert.equal(classifySmtpError(new Error('SMTP_HOST is not configured')).category, 'PERMANENT');

  const ambiguous = classifySmtpError({ code: 'ETIMEDOUT', command: 'DATA', message: 'Socket timeout' });
  assert.equal(ambiguous.category, 'TRANSIENT');
  assert.equal(ambiguous.isAmbiguousTimeout, true);
  assert.match(ambiguous.message, /\[AMBIGUOUS_DELIVERY\]/);
});

test('3.2 Outbox state machine prevents invalid transitions, enforces nextAttemptAt, and supports dead-letter requeue', async () => {
  const outboxService = app.get(EmailOutboxService);
  const { outbox } = await outboxService.persistOutbox({
    to: 'state@example.test',
    subject: 'State Machine',
    text: 'State',
    html: '<p>State</p>',
    templateName: 'state_test',
    dedupeKey: `state:${uid('s')}`,
  });
  createdOutboxIds.push(outbox.id);

  // Cannot markSent before PROCESSING
  assert.equal(await outboxService.markSent(outbox.id), false);

  // Future nextAttemptAt prevents claim when respectNextAttemptAt=true
  await prisma.emailOutbox.update({
    where: { id: outbox.id },
    data: { nextAttemptAt: new Date(Date.now() + 60_000) },
  });
  assert.equal(await outboxService.claimForProcessing(outbox.id, true), false);

  // Reset nextAttemptAt -> concurrent claim allows exactly one winner
  await prisma.emailOutbox.update({
    where: { id: outbox.id },
    data: { nextAttemptAt: new Date(Date.now() - 1000) },
  });
  const [c1, c2] = await Promise.all([
    outboxService.claimForProcessing(outbox.id, true),
    outboxService.claimForProcessing(outbox.id, true),
  ]);
  assert.equal(Number(c1) + Number(c2), 1);

  // Mark sent -> SENT cannot transition back to PENDING/PROCESSING/DEAD_LETTER and body is scrubbed
  assert.equal(await outboxService.markSent(outbox.id), true);
  const sentRow = await prisma.emailOutbox.findUnique({ where: { id: outbox.id } });
  assert.equal(sentRow?.textBody, '[REDACTED]');
  assert.equal(sentRow?.htmlBody, '[REDACTED]');
  assert.equal(await outboxService.claimForProcessing(outbox.id, false), false);
  assert.equal(await outboxService.markAttemptFailed(outbox.id, 'should ignore', true), 'SENT');
  assert.equal(await outboxService.requeueDeadLetter(outbox.id), false);

  // Permanent failure -> DEAD_LETTER -> requeueDeadLetter resets to PENDING
  const { outbox: dl } = await outboxService.persistOutbox({
    to: 'dl@example.test',
    subject: 'Dead Letter',
    text: 'DL',
    html: '<p>DL</p>',
    templateName: 'dl_test',
    dedupeKey: `dl:${uid('d')}`,
  });
  createdOutboxIds.push(dl.id);
  assert.equal(await outboxService.claimForProcessing(dl.id), true);
  assert.equal(await outboxService.markAttemptFailed(dl.id, '550 permanent', true), 'DEAD_LETTER');
  assert.equal(await outboxService.markSent(dl.id), false);
  assert.equal(await outboxService.requeueDeadLetter(dl.id), true);

  const afterRequeue = await prisma.emailOutbox.findUnique({ where: { id: dl.id } });
  assert.equal(afterRequeue.status, 'PENDING');
  assert.equal(afterRequeue.attempts, 0);

  // Deliver the requeued record so it doesn't sit PENDING for subsequent batch tests
  assert.equal(await outboxService.claimForProcessing(dl.id), true);
  assert.equal(await outboxService.markSent(dl.id), true);
});

test('3.3 Permanent SMTP 550 & 535 errors dead-letter immediately and EmailProcessor throws UnrecoverableError', async () => {
  const emailService = app.get(EmailService);
  const outboxService = app.get(EmailOutboxService);
  const processor = new EmailProcessor(emailService, outboxService);

  // 550 permanent recipient error via EmailProcessor
  const { outbox: o550 } = await outboxService.persistOutbox({
    to: 'bad@example.test',
    subject: '550 Test',
    text: '550',
    html: '<p>550</p>',
    templateName: 'p550_test',
    dedupeKey: `p550:${uid('p')}`,
  });
  createdOutboxIds.push(o550.id);

  smtpServer.setNextMode('550');
  await assert.rejects(
    processor.process({
      data: {
        outboxId: o550.id,
        to: o550.to,
        subject: o550.subject,
        text: o550.textBody,
        html: o550.htmlBody,
        templateName: o550.templateName,
        dedupeKey: o550.idempotencyKey,
      },
    }),
    (err) => err instanceof UnrecoverableError,
  );
  const row550 = await prisma.emailOutbox.findUnique({ where: { id: o550.id } });
  assert.equal(row550.status, 'DEAD_LETTER');
  assert.equal(row550.attempts, 1);

  // 535 permanent auth error via sendWithRetry aborts after 1 attempt
  smtpServer.setNextMode('535');
  const authFail = await emailService.sendWithRetry(
    {
      to: 'authfail@example.test',
      subject: 'Auth Fail',
      text: '535',
      html: '<p>535</p>',
      templateName: 'auth_fail_test',
    },
    3,
    50,
  );
  assert.equal(authFail.status, 'FAILED');
  assert.match(authFail.error, /535/);
});

test('3.4 Transient 450/451, connection drop, ambiguous timeout after accept, and deterministic Message-ID', async () => {
  const emailService = app.get(EmailService);
  const outboxService = app.get(EmailOutboxService);
  const processor = new EmailProcessor(emailService, outboxService);
  const key = `ambig:${uid('a')}`;

  const { outbox } = await outboxService.persistOutbox({
    to: 'retry@example.test',
    subject: `Transient + Ambiguous ${key}`,
    text: 'Retry body',
    html: '<p>Retry body</p>',
    templateName: 'retry_test',
    dedupeKey: key,
  });
  createdOutboxIds.push(outbox.id);

  const jobData = {
    outboxId: outbox.id,
    to: outbox.to,
    subject: outbox.subject,
    text: outbox.textBody,
    html: outbox.htmlBody,
    templateName: outbox.templateName,
    dedupeKey: outbox.idempotencyKey,
  };

  // 450 transient -> PENDING with backoff
  smtpServer.setNextMode('450');
  await assert.rejects(processor.process({ data: jobData }));
  let row = await prisma.emailOutbox.findUnique({ where: { id: outbox.id } });
  assert.equal(row.status, 'PENDING');
  assert.equal(row.attempts, 1);
  assert.match(row.lastError, /450/);

  // Simulate socket drop mid-DATA -> PENDING
  smtpServer.setNextMode('drop');
  await assert.rejects(processor.process({ data: jobData }));
  row = await prisma.emailOutbox.findUnique({ where: { id: outbox.id } });
  assert.equal(row.status, 'PENDING');
  assert.equal(row.attempts, 2);

  // Simulate server accepting DATA then timing out before 250 OK -> ambiguous retry
  smtpServer.setNextMode('timeout_after_accept');
  await assert.rejects(processor.process({ data: jobData }));
  row = await prisma.emailOutbox.findUnique({ where: { id: outbox.id } });
  assert.equal(row.status, 'PENDING');
  assert.equal(row.attempts, 3);

  // Final delivery succeeds -> SENT, and both accepted messages share identical Message-ID
  await processor.process({ data: jobData });
  row = await prisma.emailOutbox.findUnique({ where: { id: outbox.id } });
  assert.equal(row.status, 'SENT');

  const matching = smtpServer.messages.filter((m) => m.data.includes(`Subject: Transient + Ambiguous ${key}`));
  assert.equal(matching.length, 2);
  const msgId1 = matching[0].data.match(/^Message-ID:\s*(.+)$/im)?.[1]?.trim();
  const msgId2 = matching[1].data.match(/^Message-ID:\s*(.+)$/im)?.[1]?.trim();
  assert.ok(msgId1);
  assert.equal(msgId1, msgId2);
});

test('3.5 Email observability metrics & GET /email/health hide secrets and report age/failures', async () => {
  const tag = uid('obs');
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    remoteAddress: '10.20.0.1',
    payload: { email: `obs_${tag}@example.com`, password: 'StrongPassword!123', fullName: 'Obs Owner' },
  });
  assert.equal(reg.statusCode, 201);
  const owner = reg.json();
  createdUserIds.push(owner.user.id);
  createdTenantIds.push(owner.tenant.id);

  const healthRes = await app.inject({
    method: 'GET',
    url: '/email/health',
    headers: {
      authorization: `Bearer ${owner.accessToken}`,
      'x-tenant-id': owner.tenant.id,
    },
  });
  assert.equal(healthRes.statusCode, 200);
  const body = healthRes.json();
  assert.equal(typeof body.outbox.pendingCount, 'number');
  assert.equal(typeof body.outbox.processingCount, 'number');
  assert.equal(typeof body.outbox.sentCount, 'number');
  assert.equal(typeof body.outbox.deadLetterCount, 'number');
  assert.ok('oldestPendingAgeSeconds' in body.outbox);
  assert.ok('lastFailure' in body.outbox);
  assert.equal(JSON.stringify(body).includes('test-password'), false);
});
