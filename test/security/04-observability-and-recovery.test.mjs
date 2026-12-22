import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigService } from '@nestjs/config';
import {
  redactLogObject,
  sanitizeLogText,
} from '../../dist/common/observability/structured-logger.js';
import { sanitizeCorrelationId } from '../../dist/common/observability/request-context.js';
import { MetricsService } from '../../dist/modules/health/metrics.service.js';
import { WorkerHeartbeatService } from '../../dist/modules/health/worker-heartbeat.service.js';
import {
  prisma,
  uid,
  createTestApp,
  cleanupUsersByIds,
} from '../auth/helpers/auth-test-harness.mjs';

let app;
const createdUserIds = [];
const createdTenantIds = [];
const createdOutboxIds = [];
const createdHeartbeatKeys = [];

before(async () => {
  app = await createTestApp();
});

after(async () => {
  if (createdHeartbeatKeys.length) {
    await prisma.appSetting.deleteMany({ where: { key: { in: createdHeartbeatKeys } } });
  }
  if (createdOutboxIds.length) {
    await prisma.emailOutbox.deleteMany({ where: { id: { in: createdOutboxIds } } });
  }
  await cleanupUsersByIds(createdUserIds, createdTenantIds);
  await app.close();
  await prisma.$disconnect();
});

test('3E.7-1 Structured log redaction, log-injection sanitization, and correlation ID validation', async () => {
  const redacted = redactLogObject({
    authorization: 'Bearer secret-jwt',
    password: 'MyPassword!123',
    smtpPassword: 'smtp-secret',
    nested: { refreshToken: 'raw-refresh', ok: 'line1\nline2\rinjection' },
  });
  assert.equal(redacted.authorization, '[REDACTED]');
  assert.equal(redacted.password, '[REDACTED]');
  assert.equal(redacted.smtpPassword, '[REDACTED]');
  assert.equal(redacted.nested.refreshToken, '[REDACTED]');
  assert.equal(redacted.nested.ok, 'line1 line2 injection');
  assert.equal(sanitizeLogText('a\r\nb\tc'), 'a b c');

  // Correlation ID validation
  assert.equal(sanitizeCorrelationId('req-abc-12345'), 'req-abc-12345');
  const generatedFromBad = sanitizeCorrelationId('bad\ninjection');
  assert.match(generatedFromBad, /^[0-9a-f-]{36}$/i);

  // HTTP request propagates X-Request-Id and error responses include correlationId
  const res = await app.inject({
    method: 'GET',
    url: '/health/live',
    headers: { 'x-request-id': 'corr-test-12345' },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['x-request-id'], 'corr-test-12345');

  const unauth = await app.inject({
    method: 'GET',
    url: '/users/me',
    headers: { 'x-request-id': 'corr-err-99999' },
  });
  assert.equal(unauth.statusCode, 401);
  assert.equal(unauth.json().correlationId, 'corr-err-99999');
});

test('3E.7-2 Worker heartbeat creation, restart identity, stale detection, DB failure resilience, and readiness', async () => {
  const cfg = new ConfigService({
    WORKER_HEARTBEAT_STALE_MS: 5000,
    WORKER_HEARTBEAT_REQUIRED: true,
  });

  const hb1 = new WorkerHeartbeatService(prisma, cfg);
  const hb2 = new WorkerHeartbeatService(prisma, cfg);
  assert.notEqual(hb1.workerInstanceId, hb2.workerInstanceId);

  createdHeartbeatKeys.push(hb1.getHeartbeatKey(), hb2.getHeartbeatKey());

  assert.equal(await hb1.recordHeartbeat('running'), true);
  let summary = await hb1.getHeartbeatSummary();
  assert.ok(summary.healthyCount >= 1);

  // Graceful stop marks stopped
  assert.equal(await hb1.recordHeartbeat('stopped'), true);

  // Stale heartbeat detection
  assert.equal(await hb2.recordHeartbeat('running'), true);
  await prisma.appSetting.update({
    where: { key: hb2.getHeartbeatKey() },
    data: {
      value: {
        workerInstanceId: hb2.workerInstanceId,
        status: 'running',
        startedAt: new Date(Date.now() - 120_000).toISOString(),
        lastHeartbeatAt: new Date(Date.now() - 120_000).toISOString(),
        lastSuccessAt: null,
        consecutiveFailures: 0,
        uptimeSeconds: 10,
        pid: 9999,
      },
    },
  });
  summary = await hb2.getHeartbeatSummary();
  const staleInst = summary.instances.find((i) => i.workerInstanceId === hb2.workerInstanceId);
  assert.equal(staleInst?.stale, true);
  assert.equal(staleInst?.healthy, false);

  // DB failure during heartbeat does not throw
  const failingPrisma = {
    appSetting: {
      upsert: async () => {
        throw new Error('DB connection lost');
      },
    },
  };
  const hbFail = new WorkerHeartbeatService(failingPrisma, cfg);
  assert.equal(await hbFail.recordHeartbeat('running'), false);
  assert.equal(await hbFail.recordHeartbeat('running'), false);

  // Readiness fails (503) when WORKER_HEARTBEAT_REQUIRED=true and no healthy heartbeat exists
  const hbSvc = app.get(WorkerHeartbeatService);
  const origReq = hbSvc.isHeartbeatRequired.bind(hbSvc);
  const origSummary = hbSvc.getHeartbeatSummary.bind(hbSvc);
  hbSvc.isHeartbeatRequired = () => true;
  hbSvc.getHeartbeatSummary = async () => ({
    required: true,
    staleThresholdMs: 5000,
    healthyCount: 0,
    staleCount: 1,
    stoppedCount: 0,
    latestAgeMs: 120_000,
    instances: [],
  });

  const notReady = await app.inject({ method: 'GET', url: '/health/ready' });
  assert.equal(notReady.statusCode, 503);
  assert.equal(notReady.json().checks.worker.ok, false);

  hbSvc.isHeartbeatRequired = origReq;
  hbSvc.getHeartbeatSummary = origSummary;
});

test('3E.7-3 Bounded metrics and authorized diagnostics + dead-letter recovery', async () => {
  const tag = uid('obs7');
  const regOwner = await app.inject({
    method: 'POST',
    url: '/auth/register',
    remoteAddress: '10.30.0.1',
    payload: { email: `own_${tag}@example.com`, password: 'StrongPassword!123', fullName: 'Obs Owner' },
  });
  const regMember = await app.inject({
    method: 'POST',
    url: '/auth/register',
    remoteAddress: '10.30.0.2',
    payload: { email: `mem_${tag}@example.com`, password: 'StrongPassword!123', fullName: 'Obs Member' },
  });
  assert.equal(regOwner.statusCode, 201);
  assert.equal(regMember.statusCode, 201);
  const owner = regOwner.json();
  const member = regMember.json();
  createdUserIds.push(owner.user.id, member.user.id);
  createdTenantIds.push(owner.tenant.id, member.tenant.id);

  // Add member as MEMBER to owner's tenant
  const addMem = await app.inject({
    method: 'POST',
    url: `/tenants/${owner.tenant.id}/members`,
    headers: { authorization: `Bearer ${owner.accessToken}` },
    payload: { email: member.user.email, role: 'MEMBER' },
  });
  assert.equal(addMem.statusCode, 201);

  // Create a DEAD_LETTER outbox record
  const dl = await prisma.emailOutbox.create({
    data: {
      idempotencyKey: `diag-dl:${tag}`,
      to: 'secret-recipient@example.test',
      subject: 'Sensitive Subject',
      textBody: 'Sensitive Token 12345',
      htmlBody: '<p>Sensitive Token 12345</p>',
      templateName: 'diag_test',
      status: 'DEAD_LETTER',
      attempts: 5,
      maxAttempts: 5,
      lastError: '550 Recipient rejected',
    },
  });
  createdOutboxIds.push(dl.id);

  // Unauthenticated -> 401
  const unauth = await app.inject({ method: 'GET', url: '/diagnostics/metrics' });
  assert.equal(unauth.statusCode, 401);

  // MEMBER -> 403
  const memMetrics = await app.inject({
    method: 'GET',
    url: '/diagnostics/metrics',
    headers: {
      authorization: `Bearer ${member.accessToken}`,
      'x-tenant-id': owner.tenant.id,
    },
  });
  assert.equal(memMetrics.statusCode, 403);

  const memRequeue = await app.inject({
    method: 'POST',
    url: `/diagnostics/email/dead-letters/${dl.id}/requeue`,
    headers: {
      authorization: `Bearer ${member.accessToken}`,
      'x-tenant-id': owner.tenant.id,
    },
  });
  assert.equal(memRequeue.statusCode, 403);

  // OWNER -> 200 on metrics & dead-letters, and no PII/body exposed
  const ownMetrics = await app.inject({
    method: 'GET',
    url: '/diagnostics/metrics',
    headers: {
      authorization: `Bearer ${owner.accessToken}`,
      'x-tenant-id': owner.tenant.id,
    },
  });
  assert.equal(ownMetrics.statusCode, 200);
  const metricsBody = ownMetrics.json();
  assert.ok(metricsBody.http.totalRequests >= 1);
  assert.ok(metricsBody.outbox.deadLetterCount >= 1);

  const listDl = await app.inject({
    method: 'GET',
    url: '/diagnostics/email/dead-letters',
    headers: {
      authorization: `Bearer ${owner.accessToken}`,
      'x-tenant-id': owner.tenant.id,
    },
  });
  assert.equal(listDl.statusCode, 200);
  const dlJson = JSON.stringify(listDl.json());
  assert.equal(dlJson.includes('secret-recipient@example.test'), false);
  assert.equal(dlJson.includes('Sensitive Token 12345'), false);

  // OWNER requeues DEAD_LETTER -> 200 & AuditLog recorded
  const requeueRes = await app.inject({
    method: 'POST',
    url: `/diagnostics/email/dead-letters/${dl.id}/requeue`,
    headers: {
      authorization: `Bearer ${owner.accessToken}`,
      'x-tenant-id': owner.tenant.id,
    },
  });
  assert.equal(requeueRes.statusCode, 200);
  assert.equal(requeueRes.json().requeued, true);

  const afterDl = await prisma.emailOutbox.findUnique({ where: { id: dl.id } });
  assert.equal(afterDl?.status, 'PENDING');

  const audit = await prisma.auditLog.findFirst({
    where: { tenantId: owner.tenant.id, action: 'email.outbox_requeued', entityId: dl.id },
  });
  assert.ok(audit);

  // MetricsService cardinality check
  const mSvc = app.get(MetricsService);
  const snap = mSvc.getSnapshot();
  assert.deepEqual(Object.keys(snap.http.byMethod).sort(), ['DELETE', 'GET', 'OTHER', 'PATCH', 'POST']);
});
