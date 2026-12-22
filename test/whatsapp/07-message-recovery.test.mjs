import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { WhatsAppMessageService } from '../../dist/modules/whatsapp/whatsapp-message.service.js';
import { WhatsAppMessageRecoveryService } from '../../dist/modules/whatsapp/whatsapp-message-recovery.service.js';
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
const originalIsWorker = process.env.IS_WORKER_RUNTIME;

before(async () => {
  app = await createTestApp();
});

after(async () => {
  process.env.IS_WORKER_RUNTIME = originalIsWorker;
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
    payload: { name: `RecLine_${uid('r')}`, dailyLimit, minDelaySec: 5, maxDelaySec: 15 },
  });
  assert.equal(res.statusCode, 201);
  const inst = res.json().instance;
  await prisma.whatsappInstance.update({
    where: { id: inst.id },
    data: { status: 'AUTHORIZED' },
  });
  return inst;
}

function createMockRedis(initialReady = true) {
  let ready = initialReady;
  return {
    setReady(val) {
      ready = val;
    },
    isReady() {
      return ready;
    },
    isWhatsAppQueueEnabled() {
      return ready;
    },
    getClient() {
      return null;
    },
  };
}

function createMockSendQueue({ delayMs = 0, shouldFail = false } = {}) {
  const jobs = new Map();
  const addCalls = [];
  return {
    jobs,
    addCalls,
    async getJob(jobId) {
      return jobs.get(jobId) ?? null;
    },
    async add(name, data, opts) {
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      if (shouldFail) {
        throw new Error('Redis ECONNRESET');
      }
      addCalls.push({ name, data, opts });
      const job = { id: opts?.jobId ?? data.messageId, name, data, opts };
      jobs.set(job.id, job);
      return job;
    },
  };
}

test('4.8.1-1 Worker-only runtime guard and module registration', () => {
  process.env.IS_WORKER_RUNTIME = 'false';
  assert.throws(
    () => new WhatsAppMessageRecoveryService(prisma, createMockRedis(true), createMockSendQueue()),
    /Worker runtime/,
  );

  const apiModule = WhatsAppModule.forRoot();
  const apiProviders = apiModule.providers ?? [];
  assert.equal(
    apiProviders.includes(WhatsAppMessageRecoveryService),
    false,
    'API runtime must not register WhatsAppMessageRecoveryService',
  );

  process.env.IS_WORKER_RUNTIME = 'true';
  const workerModule = WhatsAppModule.forRoot();
  const workerProviders = workerModule.providers ?? [];
  assert.equal(
    workerProviders.includes(WhatsAppMessageRecoveryService),
    true,
    'Worker runtime must register WhatsAppMessageRecoveryService',
  );
});

test('4.8.1-2 Redis unavailable during submit, reconnect recovery, and zero quota double-count', async () => {
  process.env.IS_WORKER_RUNTIME = 'true';
  const tag = uid('rec2');
  const owner = await registerUser(`rec2_${tag}@example.com`, 'Recovery Owner', '10.48.1.1');
  const inst = await createAuthorizedInstance(owner.tenant.id, owner.accessToken);

  const mockRedis = createMockRedis(false);
  const failingQueue = createMockSendQueue({ shouldFail: true });
  const msgService = new WhatsAppMessageService(
    prisma,
    mockRedis,
    {},
    {},
    failingQueue,
  );

  // Submit while Redis is down -> durable QUEUED message + UsageRecord = 1
  const enq = await msgService.enqueueTextMessage(owner.tenant.id, inst.id, {
    to: '+919876543210',
    body: 'Offline durable message',
  });
  assert.equal(enq.queueUnavailable, true);
  assert.equal(enq.queued, false);
  assert.equal(enq.message.status, 'QUEUED');

  const usageBefore = await prisma.usageRecord.findFirst({
    where: { tenantId: owner.tenant.id, instanceId: inst.id },
  });
  assert.equal(usageBefore?.messagesSent, 1);

  // Recovery while Redis is still unavailable -> returns redisUnavailable: true
  const liveQueue = createMockSendQueue();
  const recovery = new WhatsAppMessageRecoveryService(prisma, mockRedis, liveQueue);
  const offlineRes = await recovery.recoverPendingMessages(1000);
  assert.equal(offlineRes.redisUnavailable, true);
  assert.equal(offlineRes.recovered, 0);
  assert.equal(liveQueue.addCalls.length, 0);

  // Redis reconnects -> recovery enqueues the QUEUED message with deterministic jobId
  mockRedis.setReady(true);
  const onlineRes = await recovery.recoverPendingMessages(1000);
  assert.equal(onlineRes.redisUnavailable, false);
  assert.ok(onlineRes.recovered >= 1);
  assert.equal(onlineRes.failed, 0);

  const recoveredCall = liveQueue.addCalls.find((c) => c.data.messageId === enq.message.id);
  assert.ok(recoveredCall, 'Expected message to be enqueued into wa-send');
  assert.equal(recoveredCall.name, 'send-text');
  assert.equal(recoveredCall.opts.jobId, enq.message.id);
  assert.equal(recoveredCall.data.tenantId, owner.tenant.id);
  assert.equal(recoveredCall.data.instanceId, inst.id);

  // Daily quota must NOT be double-counted
  const usageAfter = await prisma.usageRecord.findFirst({
    where: { tenantId: owner.tenant.id, instanceId: inst.id },
  });
  assert.equal(usageAfter?.messagesSent, 1);

  const metrics = recovery.getMetrics();
  assert.ok(metrics.totalRecovered >= 1);
  assert.equal(metrics.totalFailed, 0);
  assert.ok(metrics.lastRunAt);
});

test('4.8.1-3 Duplicate recovery skip and worker restart recovery', async () => {
  process.env.IS_WORKER_RUNTIME = 'true';
  const tag = uid('rec3');
  const owner = await registerUser(`rec3_${tag}@example.com`, 'Restart Owner', '10.48.1.2');
  const inst = await createAuthorizedInstance(owner.tenant.id, owner.accessToken);

  const msg = await prisma.message.create({
    data: {
      tenantId: owner.tenant.id,
      instanceId: inst.id,
      direction: 'OUTBOUND',
      messageType: 'TEXT',
      remoteJid: '919876543211@s.whatsapp.net',
      body: 'Restart test',
      status: 'QUEUED',
      scheduledAt: new Date(Date.now() - 5000),
    },
  });

  const mockRedis = createMockRedis(true);
  const queue = createMockSendQueue();

  // First worker run enqueues
  const worker1 = new WhatsAppMessageRecoveryService(prisma, mockRedis, queue);
  const res1 = await worker1.recoverPendingMessages(1000);
  assert.ok(res1.recovered >= 1);
  assert.equal(queue.addCalls.filter((c) => c.data.messageId === msg.id).length, 1);

  // Duplicate run on same queue (getJob returns existing job) -> skipped, not re-added
  const res2 = await worker1.recoverPendingMessages(1000);
  assert.ok(res2.skipped >= 1);
  assert.equal(queue.addCalls.filter((c) => c.data.messageId === msg.id).length, 1);

  // Simulate worker restart where Redis job was lost (fresh queue) -> re-enqueues cleanly
  const restartedQueue = createMockSendQueue();
  const worker2 = new WhatsAppMessageRecoveryService(prisma, mockRedis, restartedQueue);
  const res3 = await worker2.recoverPendingMessages(1000);
  assert.ok(res3.recovered >= 1);
  assert.equal(restartedQueue.addCalls.filter((c) => c.data.messageId === msg.id).length, 1);
});

test('4.8.1-4 Concurrent recovery workers do not double-enqueue (SKIP LOCKED)', async () => {
  process.env.IS_WORKER_RUNTIME = 'true';
  const tag = uid('rec4');
  const owner = await registerUser(`rec4_${tag}@example.com`, 'Conc Owner', '10.48.1.3');
  const inst = await createAuthorizedInstance(owner.tenant.id, owner.accessToken);

  const msg = await prisma.message.create({
    data: {
      tenantId: owner.tenant.id,
      instanceId: inst.id,
      direction: 'OUTBOUND',
      messageType: 'TEXT',
      remoteJid: '919876543212@s.whatsapp.net',
      body: 'Concurrent test',
      status: 'QUEUED',
      scheduledAt: new Date(Date.now() - 5000),
    },
  });

  const mockRedis = createMockRedis(true);
  const sharedQueue = createMockSendQueue({ delayMs: 50 });

  const workerA = new WhatsAppMessageRecoveryService(prisma, mockRedis, sharedQueue);
  const workerB = new WhatsAppMessageRecoveryService(prisma, mockRedis, sharedQueue);

  const [outA, outB] = await Promise.all([
    workerA.recoverPendingMessages(1000),
    workerB.recoverPendingMessages(1000),
  ]);

  const msgCalls = sharedQueue.addCalls.filter((c) => c.data.messageId === msg.id);
  assert.equal(msgCalls.length, 1, 'FOR UPDATE SKIP LOCKED must allow only one worker to enqueue');
  assert.equal(outA.recovered + outB.recovered >= 1, true);
});

test('4.8.1-5 Ignores non-QUEUED / INBOUND messages and retries failed queue insertions', async () => {
  process.env.IS_WORKER_RUNTIME = 'true';
  const tag = uid('rec5');
  const owner = await registerUser(`rec5_${tag}@example.com`, 'Status Owner', '10.48.1.4');
  const inst = await createAuthorizedInstance(owner.tenant.id, owner.accessToken);

  const [mProc, mSent, mFail, mIn, mQueued] = await Promise.all([
    prisma.message.create({
      data: {
        tenantId: owner.tenant.id,
        instanceId: inst.id,
        direction: 'OUTBOUND',
        messageType: 'TEXT',
        remoteJid: '919800000001@s.whatsapp.net',
        body: 'proc',
        status: 'PROCESSING',
      },
    }),
    prisma.message.create({
      data: {
        tenantId: owner.tenant.id,
        instanceId: inst.id,
        direction: 'OUTBOUND',
        messageType: 'TEXT',
        remoteJid: '919800000002@s.whatsapp.net',
        body: 'sent',
        status: 'SENT',
      },
    }),
    prisma.message.create({
      data: {
        tenantId: owner.tenant.id,
        instanceId: inst.id,
        direction: 'OUTBOUND',
        messageType: 'TEXT',
        remoteJid: '919800000003@s.whatsapp.net',
        body: 'fail',
        status: 'FAILED',
      },
    }),
    prisma.message.create({
      data: {
        tenantId: owner.tenant.id,
        instanceId: inst.id,
        direction: 'INBOUND',
        messageType: 'TEXT',
        remoteJid: '919800000004@s.whatsapp.net',
        body: 'inbound',
        status: 'QUEUED',
      },
    }),
    prisma.message.create({
      data: {
        tenantId: owner.tenant.id,
        instanceId: inst.id,
        direction: 'OUTBOUND',
        messageType: 'TEXT',
        remoteJid: '919800000005@s.whatsapp.net',
        body: 'queued-retry',
        status: 'QUEUED',
      },
    }),
  ]);

  const mockRedis = createMockRedis(true);
  const failingQueue = createMockSendQueue({ shouldFail: true });
  const recoveryFail = new WhatsAppMessageRecoveryService(prisma, mockRedis, failingQueue);

  const failRes = await recoveryFail.recoverPendingMessages(1000);
  assert.ok(failRes.failed >= 1);
  assert.equal(recoveryFail.getMetrics().totalFailed >= 1, true);

  // Message remains QUEUED and is recovered on next healthy poll
  const stillQueued = await prisma.message.findUnique({ where: { id: mQueued.id } });
  assert.equal(stillQueued?.status, 'QUEUED');

  const healthyQueue = createMockSendQueue();
  const recoveryOk = new WhatsAppMessageRecoveryService(prisma, mockRedis, healthyQueue);
  await recoveryOk.recoverPendingMessages(1000);

  const enqueuedIds = new Set(healthyQueue.addCalls.map((c) => c.data.messageId));
  assert.equal(enqueuedIds.has(mQueued.id), true);
  assert.equal(enqueuedIds.has(mProc.id), false);
  assert.equal(enqueuedIds.has(mSent.id), false);
  assert.equal(enqueuedIds.has(mFail.id), false);
  assert.equal(enqueuedIds.has(mIn.id), false);
});

test('4.8.1-6 Tenant and instance isolation (DISCONNECTED, deleted, SUSPENDED)', async () => {
  process.env.IS_WORKER_RUNTIME = 'true';
  const tag = uid('rec6');
  const activeOwner = await registerUser(`rec6a_${tag}@example.com`, 'Active Owner', '10.48.1.5');
  const suspOwner = await registerUser(`rec6b_${tag}@example.com`, 'Susp Owner', '10.48.1.6');

  const disconnInst = await createAuthorizedInstance(activeOwner.tenant.id, activeOwner.accessToken);
  await prisma.whatsappInstance.update({
    where: { id: disconnInst.id },
    data: { status: 'DISCONNECTED' },
  });

  const deletedInst = await createAuthorizedInstance(activeOwner.tenant.id, activeOwner.accessToken);
  await prisma.whatsappInstance.update({
    where: { id: deletedInst.id },
    data: { deletedAt: new Date() },
  });

  const suspInst = await createAuthorizedInstance(suspOwner.tenant.id, suspOwner.accessToken);
  await prisma.tenant.update({
    where: { id: suspOwner.tenant.id },
    data: { status: 'SUSPENDED' },
  });

  const [mDisconn, mDelInst, mSuspTenant] = await Promise.all([
    prisma.message.create({
      data: {
        tenantId: activeOwner.tenant.id,
        instanceId: disconnInst.id,
        direction: 'OUTBOUND',
        messageType: 'TEXT',
        remoteJid: '919800000011@s.whatsapp.net',
        body: 'disconn',
        status: 'QUEUED',
      },
    }),
    prisma.message.create({
      data: {
        tenantId: activeOwner.tenant.id,
        instanceId: deletedInst.id,
        direction: 'OUTBOUND',
        messageType: 'TEXT',
        remoteJid: '919800000012@s.whatsapp.net',
        body: 'delinst',
        status: 'QUEUED',
      },
    }),
    prisma.message.create({
      data: {
        tenantId: suspOwner.tenant.id,
        instanceId: suspInst.id,
        direction: 'OUTBOUND',
        messageType: 'TEXT',
        remoteJid: '919800000013@s.whatsapp.net',
        body: 'susptenant',
        status: 'QUEUED',
      },
    }),
  ]);

  const queue = createMockSendQueue();
  const recovery = new WhatsAppMessageRecoveryService(prisma, createMockRedis(true), queue);
  await recovery.recoverPendingMessages(1000);

  const enqueuedIds = new Set(queue.addCalls.map((c) => c.data.messageId));
  assert.equal(enqueuedIds.has(mDisconn.id), false);
  assert.equal(enqueuedIds.has(mDelInst.id), false);
  assert.equal(enqueuedIds.has(mSuspTenant.id), false);
});
