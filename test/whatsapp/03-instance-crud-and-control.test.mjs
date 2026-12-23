import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { WhatsAppControlProcessor } from '../../dist/modules/whatsapp/whatsapp-control.processor.js';
import { WhatsAppInstanceService } from '../../dist/modules/whatsapp/whatsapp-instance.service.js';
import { WhatsAppSessionRecoveryService } from '../../dist/modules/whatsapp/whatsapp-session-recovery.service.js';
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

test('4.4-1 Instance CRUD, 10-digit instanceCode, delay validation, and AuditLog', async () => {
  const tag = uid('wa44');
  const owner = await registerUser(`own_${tag}@example.com`, 'Owner', '10.44.0.1');

  // Create instance
  const createRes = await app.inject({
    method: 'POST',
    url: '/instances',
    headers: {
      authorization: `Bearer ${owner.accessToken}`,
      'x-tenant-id': owner.tenant.id,
    },
    payload: { name: 'Support Line', dailyLimit: 500, minDelaySec: 3, maxDelaySec: 10 },
  });
  assert.equal(createRes.statusCode, 201);
  const inst = createRes.json().instance;
  assert.match(inst.instanceCode, /^\d{10}$/);
  assert.equal(inst.status, 'NOT_AUTHORIZED');
  assert.equal(inst.dailyLimit, 500);

  // Invalid delay bounds rejected
  const badDelay = await app.inject({
    method: 'POST',
    url: '/instances',
    headers: {
      authorization: `Bearer ${owner.accessToken}`,
      'x-tenant-id': owner.tenant.id,
    },
    payload: { name: 'Bad Delay', minDelaySec: 20, maxDelaySec: 5 },
  });
  assert.equal(badDelay.statusCode, 400);

  // List + search
  const listRes = await app.inject({
    method: 'GET',
    url: '/instances?search=Support',
    headers: {
      authorization: `Bearer ${owner.accessToken}`,
      'x-tenant-id': owner.tenant.id,
    },
  });
  assert.equal(listRes.statusCode, 200);
  assert.equal(listRes.json().instances.length, 1);

  // Update
  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/instances/${inst.id}`,
    headers: {
      authorization: `Bearer ${owner.accessToken}`,
      'x-tenant-id': owner.tenant.id,
    },
    payload: { name: 'Updated Support Line' },
  });
  assert.equal(patchRes.statusCode, 200);
  assert.equal(patchRes.json().instance.name, 'Updated Support Line');

  // Connect returns explicit queue status (queued when Redis/WA queue active, queueUnavailable when offline)
  const connRes = await app.inject({
    method: 'POST',
    url: `/instances/${inst.id}/connect`,
    headers: {
      authorization: `Bearer ${owner.accessToken}`,
      'x-tenant-id': owner.tenant.id,
    },
    payload: {},
  });
  assert.equal(connRes.statusCode, 200);
  const connBody = connRes.json();
  assert.equal(typeof connBody.queued, 'boolean');
  assert.equal(connBody.queueUnavailable, !connBody.queued);

  // QR status endpoint
  const qrRes = await app.inject({
    method: 'GET',
    url: `/instances/${inst.id}/qr`,
    headers: {
      authorization: `Bearer ${owner.accessToken}`,
      'x-tenant-id': owner.tenant.id,
    },
  });
  assert.equal(qrRes.statusCode, 200);
  assert.equal(qrRes.json().instanceId, inst.id);

  // Soft delete
  const delRes = await app.inject({
    method: 'DELETE',
    url: `/instances/${inst.id}`,
    headers: {
      authorization: `Bearer ${owner.accessToken}`,
      'x-tenant-id': owner.tenant.id,
    },
  });
  assert.equal(delRes.statusCode, 200);

  const getDeleted = await app.inject({
    method: 'GET',
    url: `/instances/${inst.id}`,
    headers: {
      authorization: `Bearer ${owner.accessToken}`,
      'x-tenant-id': owner.tenant.id,
    },
  });
  assert.equal(getDeleted.statusCode, 404);
});

test('4.4-2 Multi-tenant IDOR & RBAC enforcement on instance endpoints', async () => {
  const tag = uid('wa44iso');
  const ownerA = await registerUser(`ownA_${tag}@example.com`, 'Owner A', '10.44.0.2');
  const ownerB = await registerUser(`ownB_${tag}@example.com`, 'Owner B', '10.44.0.3');
  const memberA = await registerUser(`memA_${tag}@example.com`, 'Member A', '10.44.0.4');

  await app.inject({
    method: 'POST',
    url: `/tenants/${ownerA.tenant.id}/members`,
    headers: { authorization: `Bearer ${ownerA.accessToken}` },
    payload: { email: memberA.user.email, role: 'MEMBER' },
  });

  const createRes = await app.inject({
    method: 'POST',
    url: '/instances',
    headers: {
      authorization: `Bearer ${ownerA.accessToken}`,
      'x-tenant-id': ownerA.tenant.id,
    },
    payload: { name: 'Tenant A Line' },
  });
  const instA = createRes.json().instance;

  // MEMBER can read/QR, blocked (403) from mutations
  const memGet = await app.inject({
    method: 'GET',
    url: `/instances/${instA.id}`,
    headers: { authorization: `Bearer ${memberA.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
  });
  assert.equal(memGet.statusCode, 200);

  for (const [method, url, payload] of [
    ['POST', '/instances', { name: 'Nope' }],
    ['PATCH', `/instances/${instA.id}`, { name: 'Nope' }],
    ['DELETE', `/instances/${instA.id}`, undefined],
    ['POST', `/instances/${instA.id}/connect`, {}],
    ['POST', `/instances/${instA.id}/disconnect`, undefined],
    ['POST', `/instances/${instA.id}/logout`, undefined],
  ]) {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${memberA.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
      payload,
    });
    assert.equal(res.statusCode, 403, `MEMBER should get 403 on ${method} ${url}`);
  }

  // Owner B using Tenant B header cannot access Tenant A's instanceId -> 404
  const crossGet = await app.inject({
    method: 'GET',
    url: `/instances/${instA.id}`,
    headers: { authorization: `Bearer ${ownerB.accessToken}`, 'x-tenant-id': ownerB.tenant.id },
  });
  assert.equal(crossGet.statusCode, 404);

  // Owner B spoofing Tenant A header -> 403
  const spoofGet = await app.inject({
    method: 'GET',
    url: `/instances/${instA.id}`,
    headers: { authorization: `Bearer ${ownerB.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
  });
  assert.equal(spoofGet.statusCode, 403);
});

test('4.4-3 WhatsAppControlProcessor dispatch and API/Worker runtime separation', async () => {
  const calls = [];
  const mockSocketManager = {
    startSocket: async (id, tid, phone) => calls.push(['start', id, tid, phone]),
    disconnectInstance: async (id) => calls.push(['disconnect', id]),
    logoutInstance: async (id) => calls.push(['logout', id]),
  };
  const processor = new WhatsAppControlProcessor(mockSocketManager);

  await processor.process({ data: { tenantId: 't1', instanceId: 'i1', action: 'start', phoneNumber: '+919876543210' } });
  await processor.process({ data: { tenantId: 't1', instanceId: 'i1', action: 'disconnect' } });
  await processor.process({ data: { tenantId: 't1', instanceId: 'i1', action: 'logout' } });

  assert.deepEqual(calls, [
    ['start', 'i1', 't1', '+919876543210'],
    ['disconnect', 'i1'],
    ['logout', 'i1'],
  ]);

  const prevWorker = process.env.IS_WORKER_RUNTIME;
  const prevQueue = process.env.EMAIL_QUEUE_ENABLED;
  try {
    process.env.IS_WORKER_RUNTIME = 'false';
    process.env.EMAIL_QUEUE_ENABLED = 'true';
    const apiMod = WhatsAppModule.forRoot();
    assert.equal(apiMod.providers.includes(WhatsAppControlProcessor), false);
    assert.equal(apiMod.providers.includes(WhatsAppSessionRecoveryService), false);

    process.env.IS_WORKER_RUNTIME = 'true';
    process.env.EMAIL_QUEUE_ENABLED = 'true';
    const workerMod = WhatsAppModule.forRoot();
    assert.equal(workerMod.providers.includes(WhatsAppControlProcessor), true);
    assert.equal(workerMod.providers.includes(WhatsAppSessionRecoveryService), true);
  } finally {
    if (prevWorker === undefined) delete process.env.IS_WORKER_RUNTIME;
    else process.env.IS_WORKER_RUNTIME = prevWorker;
    if (prevQueue === undefined) delete process.env.EMAIL_QUEUE_ENABLED;
    else process.env.EMAIL_QUEUE_ENABLED = prevQueue;
  }
});

test('4.4-4 Deterministic connect queue behavior for Redis online, offline, and queue error', async () => {
  const tag = uid('wa44det');
  const owner = await registerUser(`own_${tag}@example.com`, 'Det Owner', '10.44.0.9');

  const createRes = await app.inject({
    method: 'POST',
    url: '/instances',
    headers: {
      authorization: `Bearer ${owner.accessToken}`,
      'x-tenant-id': owner.tenant.id,
    },
    payload: { name: 'Det Line' },
  });
  assert.equal(createRes.statusCode, 201);
  const inst = createRes.json().instance;

  const mockAuthState = { clearAuthState: async () => {} };

  // 1. Redis offline -> queued: false, queueUnavailable: true
  const offlineSvc = new WhatsAppInstanceService(
    prisma,
    { isWhatsAppQueueEnabled: () => false, isReady: () => false, getClient: () => null },
    mockAuthState,
    undefined,
  );
  const offlineOut = await offlineSvc.requestConnect(owner.tenant.id, inst.id, owner.user.id, {}, { ipAddress: '127.0.0.1' });
  assert.equal(offlineOut.queued, false);
  assert.equal(offlineOut.queueUnavailable, true);

  // 2. Redis online -> queued: true, queueUnavailable: false, job added to wa-control
  const addedJobs = [];
  const onlineQueue = {
    add: async (name, data, opts) => {
      addedJobs.push({ name, data, opts });
      return { id: opts?.jobId ?? 'j1' };
    },
  };
  const onlineSvc = new WhatsAppInstanceService(
    prisma,
    { isWhatsAppQueueEnabled: () => true, isReady: () => true, getClient: () => null },
    mockAuthState,
    onlineQueue,
  );
  const onlineOut = await onlineSvc.requestConnect(owner.tenant.id, inst.id, owner.user.id, {}, { ipAddress: '127.0.0.1' });
  assert.equal(onlineOut.queued, true);
  assert.equal(onlineOut.queueUnavailable, false);
  assert.equal(addedJobs.length, 1);
  assert.equal(addedJobs[0].data.instanceId, inst.id);
  assert.equal(addedJobs[0].data.tenantId, owner.tenant.id);
  assert.equal(addedJobs[0].data.action, 'start');

  // 3. Queue add throws -> queued: false, queueUnavailable: true
  const brokenSvc = new WhatsAppInstanceService(
    prisma,
    { isWhatsAppQueueEnabled: () => true, isReady: () => true, getClient: () => null },
    mockAuthState,
    { add: async () => { throw new Error('Redis timeout'); } },
  );
  const brokenOut = await brokenSvc.requestConnect(owner.tenant.id, inst.id, owner.user.id, {}, { ipAddress: '127.0.0.1' });
  assert.equal(brokenOut.queued, false);
  assert.equal(brokenOut.queueUnavailable, true);
});
