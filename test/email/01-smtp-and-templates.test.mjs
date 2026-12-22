import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigService } from '@nestjs/config';
import { validateEnv } from '../../dist/config/env.validation.js';
import { EmailOutboxService } from '../../dist/modules/email/email-outbox.service.js';
import { EmailService } from '../../dist/modules/email/email.service.js';
import { RedisService } from '../../dist/modules/redis/redis.service.js';
import {
  renderEmailVerification,
  renderPasswordChanged,
  renderPasswordReset,
  renderWorkspaceInvitation,
} from '../../dist/modules/email/email.templates.js';
import { createLocalSmtpServer } from './helpers/local-smtp-server.mjs';

let smtpServer;
let smtpPort;
let app;
let prisma;
let uid;
let cleanupUsersByIds;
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
  process.env.SMTP_PASSWORD = 'super-secret-smtp-password';
  process.env.SMTP_FROM_EMAIL = 'noreply@example.test';
  process.env.SMTP_FROM_NAME = 'WhatsAPI Test';

  const harness = await import('../auth/helpers/auth-test-harness.mjs');
  prisma = harness.prisma;
  uid = harness.uid;
  cleanupUsersByIds = harness.cleanupUsersByIds;
  app = await harness.createTestApp();
});

after(async () => {
  delete process.env.SMTP_ENABLED;
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_PORT;
  delete process.env.SMTP_PASSWORD;
  await cleanupUsersByIds(createdUserIds, createdTenantIds);
  await app.close();
  await smtpServer.close();
  await prisma.$disconnect();
});

test('1.1 validateEnv rejects SMTP_ENABLED=true without SMTP_HOST/SMTP_FROM_EMAIL', () => {
  assert.throws(
    () =>
      validateEnv({
        DATABASE_URL: 'postgresql://a:b@localhost:5432/db',
        JWT_ACCESS_SECRET: '12345678901234567890123456789012',
        SMTP_ENABLED: 'true',
      }),
    /SMTP_HOST and SMTP_FROM_EMAIL are required/,
  );
});

test('1.2 Email templates render and escape HTML', () => {
  const v = renderEmailVerification({
    fullName: '<script>alert(1)</script>',
    verifyUrl: 'https://app.test/verify?t=abc',
    expiresHours: 24,
  });
  assert.ok(!v.html.includes('<script>'));
  assert.ok(v.html.includes('&lt;script&gt;'));
  assert.ok(v.text.includes('https://app.test/verify?t=abc'));

  const r = renderPasswordReset({ fullName: 'Bob', resetUrl: 'https://app.test/reset', expiresMinutes: 60 });
  assert.match(r.subject, /Reset your/);
  const c = renderPasswordChanged({ fullName: 'Bob', changedAt: '2026-12-21T00:00:00Z' });
  assert.match(c.subject, /Security Alert/);
  const i = renderWorkspaceInvitation({
    inviterName: 'Alice',
    workspaceName: 'Acme',
    role: 'ADMIN',
    acceptUrl: 'https://app.test/inv',
    expiresDays: 7,
  });
  assert.ok(i.text.includes('Acme'));
});

test('1.3 SMTP verifies connection, delivers to local SMTP server, retries transient 421 failures, and handles closed port', async () => {
  const emailService = app.get(EmailService);
  const verify = await emailService.verifyConnection();
  assert.deepEqual(verify, { ok: true, enabled: true, message: 'SMTP connection verified' });

  await emailService.sendNow({
    to: 'recipient@example.test',
    subject: 'SMTP Test',
    text: 'Hello',
    html: '<p>Hello</p>',
    templateName: 'test',
  });
  assert.equal(smtpServer.messages.length, 1);
  assert.ok(smtpServer.messages[0].data.includes('Subject: SMTP Test'));

  // Transient failure x2 -> succeeds on 3rd attempt
  smtpServer.setFailNextAttempts(2);
  const retryRes = await emailService.sendWithRetry(
    {
      to: 'retry@example.test',
      subject: 'Retry Test',
      text: 'Retry',
      html: '<p>Retry</p>',
      templateName: 'retry_test',
    },
    3,
    20,
  );
  assert.equal(retryRes.delivered, true);
  assert.equal(smtpServer.messages.length, 2);

  // Closed port connection failure
  const badConfig = new ConfigService({
    SMTP_ENABLED: true,
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: 1,
    SMTP_TIMEOUT_MS: 1000,
    SMTP_FROM_EMAIL: 'a@b.com',
  });
  const badEmailService = new EmailService(
    badConfig,
    app.get(EmailOutboxService),
    app.get(RedisService),
  );
  const failVerify = await badEmailService.verifyConnection();
  assert.equal(failVerify.ok, false);
});

test('1.4 GET /email/health requires OWNER/ADMIN and never exposes SMTP_PASSWORD', async () => {
  const tag = uid('emh');
  const regOwner = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `own_${tag}@example.com`, password: 'StrongPassword!123', fullName: 'Owner' },
  });
  const regMem = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `mem_${tag}@example.com`, password: 'StrongPassword!123', fullName: 'Member' },
  });
  const owner = regOwner.json();
  const mem = regMem.json();
  createdUserIds.push(owner.user.id, mem.user.id);
  createdTenantIds.push(owner.tenant.id, mem.tenant.id);

  await app.inject({
    method: 'POST',
    url: `/tenants/${owner.tenant.id}/members`,
    headers: { authorization: `Bearer ${owner.accessToken}` },
    payload: { email: mem.user.email, role: 'MEMBER' },
  });

  const ownerRes = await app.inject({
    method: 'GET',
    url: '/email/health',
    headers: {
      authorization: `Bearer ${owner.accessToken}`,
      'x-tenant-id': owner.tenant.id,
    },
  });
  assert.equal(ownerRes.statusCode, 200);
  assert.equal(ownerRes.json().ok, true);
  assert.ok(!ownerRes.body.includes('super-secret-smtp-password'));

  const memRes = await app.inject({
    method: 'GET',
    url: '/email/health',
    headers: {
      authorization: `Bearer ${mem.accessToken}`,
      'x-tenant-id': owner.tenant.id,
    },
  });
  assert.equal(memRes.statusCode, 403);
});
