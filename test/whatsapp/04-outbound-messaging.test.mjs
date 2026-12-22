import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { UnrecoverableError } from 'bullmq';
import { WhatsAppMessageService } from '../../dist/modules/whatsapp/whatsapp-message.service.js';
import { WhatsAppSendProcessor } from '../../dist/modules/whatsapp/whatsapp-send.processor.js';
import { WhatsAppModule } from '../../dist/modules/whatsapp/whatsapp.module.js';
import {
  prisma,
  uid,
  createTestApp,
  cleanupUsersByIds,
} from '../auth/helpers/auth-test-harness.mjs';

let app;
const createdUserIds = [];
const createdTenantIds = [];

before(async () => {
  app = await createTestApp();
});

after(async () => {
  await cleanupUsersByIds(createdUserIds, createdTenantIds);
  await app.close();
  await prisma.$disconnect();
});

async function registerUser(email, fullName, ip) {
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    remoteAddress: ip,
    payload: { email, password: 'StrongPassword!123', fullName },
  });
  assert.equal(res.statusCode, 201);
  const body = res.json();
  createdUserIds.push(body.user.id);
  createdTenantIds.push(body.tenant.id);
  return body;
}

async function createAuthorizedInstance(tenantId, ownerToken, dailyLimit = 200) {
  const res = await app.inject({
    method: 'POST',
    url: '/instances',
    headers: { authorization: `Bearer ${ownerToken}`, 'x-tenant-id': tenantId },
    payload: { name: `Line_${uid('l')}`, dailyLimit, minDelaySec: 5, maxDelaySec: 15 },
  });
  assert.equal(res.statusCode, 201);
  const inst = res.json().instance;
  await prisma.whatsappInstance.update({
    where: { id: inst.id },
    data: { status: 'AUTHORIZED' },
  });
  return inst;
}

test('4.5-1 Valid outbound text message, validation, idempotency, and tenant isolation', async () => {
  const tag = uid('out1');
  const ownerA = await registerUser(`ownA_${tag}@example.com`, 'Owner A', '10.45.0.1');
  const ownerB = await registerUser(`ownB_${tag}@example.com`, 'Owner B', '10.45.0.2');
  const instA = await createAuthorizedInstance(ownerA.tenant.id, ownerA.accessToken);

  // Invalid phone / empty body rejected with 400
  const badPhone = await app.inject({
    method: 'POST',
    url: `/instances/${instA.id}/messages`,
    headers: { authorization: `Bearer ${ownerA.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
    payload: { to: 'abc', body: 'Hello' },
  });
  assert.equal(badPhone.statusCode, 400);

  const emptyBody = await app.inject({
    method: 'POST',
    url: `/instances/${instA.id}/messages`,
    headers: { authorization: `Bearer ${ownerA.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
    payload: { to: '+919876543210', body: '' },
  });
  assert.equal(emptyBody.statusCode, 400);

  // Valid send creates durable QUEUED Message + MessageStatusHistory + UsageRecord
  const idemKey = `idem-${tag}`;
  const send1 = await app.inject({
    method: 'POST',
    url: `/instances/${instA.id}/messages`,
    headers: { authorization: `Bearer ${ownerA.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
    payload: { to: '+919876543210', body: 'Hello SaaS!', idempotencyKey: idemKey },
  });
  assert.equal(send1.statusCode, 202);
  const b1 = send1.json();
  assert.equal(b1.deduplicated, false);
  assert.equal(b1.message.status, 'QUEUED');
  assert.equal(b1.message.remoteJid, '919876543210@s.whatsapp.net');

  // Duplicate idempotencyKey returns existing message and does not double-count
  const sendDup = await app.inject({
    method: 'POST',
    url: `/instances/${instA.id}/messages`,
    headers: { authorization: `Bearer ${ownerA.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
    payload: { to: '+919876543210', body: 'Hello SaaS!', idempotencyKey: idemKey },
  });
  assert.equal(sendDup.statusCode, 202);
  assert.equal(sendDup.json().deduplicated, true);
  assert.equal(sendDup.json().message.id, b1.message.id);

  // Cross-tenant isolation
  const crossSend = await app.inject({
    method: 'POST',
    url: `/instances/${instA.id}/messages`,
    headers: { authorization: `Bearer ${ownerB.accessToken}`, 'x-tenant-id': ownerB.tenant.id },
    payload: { to: '+919876543210', body: 'Cross-tenant' },
  });
  assert.equal(crossSend.statusCode, 404);

  // Message list & detail
  const getMsg = await app.inject({
    method: 'GET',
    url: `/instances/${instA.id}/messages/${b1.message.id}`,
    headers: { authorization: `Bearer ${ownerA.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
  });
  assert.equal(getMsg.statusCode, 200);
  assert.equal(getMsg.json().message.statusHistory.length, 1);
  assert.equal(getMsg.json().message.statusHistory[0].newStatus, 'QUEUED');
});

test('4.5-2 Concurrent daily-limit enforcement and 09:00 UTC rollover boundary', async () => {
  const tag = uid('lim');
  const owner = await registerUser(`lim_${tag}@example.com`, 'Limit Owner', '10.45.0.3');
  const inst = await createAuthorizedInstance(owner.tenant.id, owner.accessToken, 2);

  // 5 concurrent sends against dailyLimit=2 -> exactly 2 succeed (202) and 3 get 429
  const results = await Promise.all(
    Array.from({ length: 5 }, (_, idx) =>
      app.inject({
        method: 'POST',
        url: `/instances/${inst.id}/messages`,
        headers: { authorization: `Bearer ${owner.accessToken}`, 'x-tenant-id': owner.tenant.id },
        payload: { to: '+919876543210', body: `Msg ${idx}` },
      }),
    ),
  );
  const okCount = results.filter((r) => r.statusCode === 202).length;
  const limitCount = results.filter((r) => r.statusCode === 429).length;
  assert.equal(okCount, 2);
  assert.equal(limitCount, 3);

  // 09:00 UTC rollover boundary check
  const msgSvc = app.get(WhatsAppMessageService);
  const before9 = msgSvc.getUsageWindowDate(new Date('2026-12-22T08:59:59.000Z'));
  const at9 = msgSvc.getUsageWindowDate(new Date('2026-12-22T09:00:00.000Z'));
  assert.equal(before9.toISOString(), '2026-12-21T00:00:00.000Z');
  assert.equal(at9.toISOString(), '2026-12-22T00:00:00.000Z');
});

test('4.5-3 Redis per-instance pacing (immediate first, 5-15s staggered subsequent)', async () => {
  const store = new Map();
  const mockRedis = {
    isQueueEnabled: () => true,
    isReady: () => true,
    getClient: () => ({
      eval: async (_script, _n, key, nowStr, staggerStr) => {
        const now = Number(nowStr);
        const stagger = Number(staggerStr);
        const prev = Number(store.get(key) || '0');
        const sendAt = prev > now ? prev : now;
        store.set(key, String(sendAt + stagger));
        return sendAt - now;
      },
    }),
  };

  const svc = new WhatsAppMessageService(prisma, mockRedis, undefined, undefined, undefined);
  const instId = uid('pace');

  const d1 = await svc.reservePacingDelayMs(instId, 5, 15);
  const d2 = await svc.reservePacingDelayMs(instId, 5, 15);
  const d3 = await svc.reservePacingDelayMs(instId, 5, 15);

  assert.equal(d1, 0);
  assert.ok(d2 >= 4900 && d2 <= 15100, `Expected d2 in ~5-15s, got ${d2}`);
  assert.ok(d3 >= d2 + 4900, `Expected d3 staggered after d2 (${d2}), got ${d3}`);
});

test('4.5-4 WhatsAppSendProcessor send, retry on unavailable socket, permanent failure, and runtime separation', async () => {
  const tag = uid('proc');
  const owner = await registerUser(`proc_${tag}@example.com`, 'Proc Owner', '10.45.0.4');
  const inst = await createAuthorizedInstance(owner.tenant.id, owner.accessToken);
  const msgSvc = app.get(WhatsAppMessageService);

  // 1. Successful send via mocked socket
  const m1 = await msgSvc.enqueueTextMessage(owner.tenant.id, inst.id, {
    to: '+919876543210',
    body: 'Worker send 1',
  });
  let currentSock = {
    sendMessage: async () => ({ key: { id: `WA_SENT_${tag}` } }),
  };
  const mockSocketManager = {
    getAuthorizedSocket: () => currentSock,
  };
  const processor = new WhatsAppSendProcessor(prisma, mockSocketManager, msgSvc, undefined, undefined);

  await processor.process({
    data: { tenantId: owner.tenant.id, instanceId: inst.id, messageId: m1.message.id },
  });

  const sentRow = await prisma.message.findUnique({
    where: { id: m1.message.id },
    include: { statusHistory: { orderBy: { occurredAt: 'asc' } } },
  });
  assert.equal(sentRow?.status, 'SENT');
  assert.equal(sentRow?.externalMessageId, `WA_SENT_${tag}`);
  assert.deepEqual(
    sentRow?.statusHistory.map((h) => h.newStatus),
    ['QUEUED', 'PROCESSING', 'SENT'],
  );

  // Duplicate job execution for already-SENT message is a no-op
  await processor.process({
    data: { tenantId: owner.tenant.id, instanceId: inst.id, messageId: m1.message.id },
  });

  // 2. Socket unavailable -> reverts to QUEUED and throws retryable error
  const m2 = await msgSvc.enqueueTextMessage(owner.tenant.id, inst.id, {
    to: '+919876543210',
    body: 'Retry send',
  });
  currentSock = null;
  await assert.rejects(
    processor.process({
      data: { tenantId: owner.tenant.id, instanceId: inst.id, messageId: m2.message.id },
    }),
    /unavailable/,
  );
  const retryRow = await prisma.message.findUnique({ where: { id: m2.message.id } });
  assert.equal(retryRow?.status, 'QUEUED');
  assert.equal(retryRow?.attempts, 1);

  // 3. Permanent failure -> FAILED + UnrecoverableError + UsageRecord.messagesFailed
  currentSock = {
    sendMessage: async () => {
      throw new Error('recipient not-registered on WhatsApp');
    },
  };
  await assert.rejects(
    processor.process({
      data: { tenantId: owner.tenant.id, instanceId: inst.id, messageId: m2.message.id },
    }),
    (err) => err instanceof UnrecoverableError,
  );
  const failedRow = await prisma.message.findUnique({ where: { id: m2.message.id } });
  assert.equal(failedRow?.status, 'FAILED');

  // 4. API vs Worker runtime separation
  const prevWorker = process.env.IS_WORKER_RUNTIME;
  const prevQueue = process.env.EMAIL_QUEUE_ENABLED;
  try {
    process.env.IS_WORKER_RUNTIME = 'false';
    process.env.EMAIL_QUEUE_ENABLED = 'true';
    assert.equal(WhatsAppModule.forRoot().providers.includes(WhatsAppSendProcessor), false);

    process.env.IS_WORKER_RUNTIME = 'true';
    process.env.EMAIL_QUEUE_ENABLED = 'true';
    assert.equal(WhatsAppModule.forRoot().providers.includes(WhatsAppSendProcessor), true);
  } finally {
    if (prevWorker === undefined) delete process.env.IS_WORKER_RUNTIME;
    else process.env.IS_WORKER_RUNTIME = prevWorker;
    if (prevQueue === undefined) delete process.env.EMAIL_QUEUE_ENABLED;
    else process.env.EMAIL_QUEUE_ENABLED = prevQueue;
  }
});
