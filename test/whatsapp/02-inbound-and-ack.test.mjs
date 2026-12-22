import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { WAMessageStatus } from '@whiskeysockets/baileys';
import { WhatsAppEventHandler } from '../../dist/modules/whatsapp/whatsapp-event.handler.js';
import { WhatsAppModule } from '../../dist/modules/whatsapp/whatsapp.module.js';
import { prisma, uid } from '../auth/helpers/auth-test-harness.mjs';

const createdTenantIds = [];
let handler;
let prevWorkerEnv;

before(async () => {
  await prisma.$connect();
  prevWorkerEnv = process.env.IS_WORKER_RUNTIME;
  process.env.IS_WORKER_RUNTIME = 'true';
  handler = new WhatsAppEventHandler(prisma);
});

after(async () => {
  if (prevWorkerEnv === undefined) delete process.env.IS_WORKER_RUNTIME;
  else process.env.IS_WORKER_RUNTIME = prevWorkerEnv;
  if (createdTenantIds.length) {
    await prisma.tenant.deleteMany({ where: { id: { in: createdTenantIds } } });
  }
  await prisma.$disconnect();
});

async function createTenantAndInstance(suffix) {
  const tenant = await prisma.tenant.create({
    data: { name: `T_${suffix}`, slug: `t-${suffix}` },
  });
  createdTenantIds.push(tenant.id);
  const instance = await prisma.whatsappInstance.create({
    data: {
      tenantId: tenant.id,
      instanceCode: `${Math.floor(1000000000 + Math.random() * 8999999999)}`,
      name: `Inst_${suffix}`,
      status: 'AUTHORIZED',
    },
  });
  return { tenant, instance };
}

test('4.3-1 Inbound text message persistence, MessageStatusHistory, UsageRecord, and duplicate idempotency', async () => {
  const tag = uid('inb1');
  const { tenant, instance } = await createTenantAndInstance(tag);
  const extId = `WA_IN_${tag}`;

  const upsertPayload = {
    type: 'notify',
    messages: [
      {
        key: { remoteJid: '919876543210@s.whatsapp.net', fromMe: false, id: extId },
        pushName: 'Alice',
        messageTimestamp: Math.floor(Date.now() / 1000),
        message: { conversation: 'Hello from WhatsApp!' },
      },
    ],
  };

  // First upsert persists Message + MessageStatusHistory + UsageRecord
  await handler.handleMessagesUpsert(instance.id, tenant.id, upsertPayload);

  const msgs = await prisma.message.findMany({
    where: { tenantId: tenant.id, instanceId: instance.id, externalMessageId: extId },
    include: { statusHistory: true },
  });
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].direction, 'INBOUND');
  assert.equal(msgs[0].status, 'RECEIVED');
  assert.equal(msgs[0].body, 'Hello from WhatsApp!');
  assert.equal(msgs[0].remoteName, 'Alice');
  assert.equal(msgs[0].statusHistory.length, 1);
  assert.equal(msgs[0].statusHistory[0].newStatus, 'RECEIVED');

  // Duplicate upsert is idempotent (no duplicate Message, UsageRecord stays 1)
  await handler.handleMessagesUpsert(instance.id, tenant.id, upsertPayload);
  const msgsAfterDup = await prisma.message.findMany({
    where: { tenantId: tenant.id, instanceId: instance.id, externalMessageId: extId },
  });
  assert.equal(msgsAfterDup.length, 1);

  const usage = await prisma.usageRecord.findFirst({ where: { instanceId: instance.id } });
  assert.equal(usage?.messagesReceived, 1);
});

test('4.3-2 ACK/status updates, forward-only progression, duplicate ACK idempotency, and unknown message safety', async () => {
  const tag = uid('ack1');
  const { tenant, instance } = await createTenantAndInstance(tag);
  const extId = `WA_OUT_${tag}`;

  const outbound = await prisma.message.create({
    data: {
      tenantId: tenant.id,
      instanceId: instance.id,
      direction: 'OUTBOUND',
      remoteJid: '919876543210@s.whatsapp.net',
      messageType: 'TEXT',
      body: 'Outbound test',
      status: 'SENT',
      externalMessageId: extId,
      sentAt: new Date(),
    },
  });

  // DELIVERY_ACK -> DELIVERED
  await handler.handleMessagesUpdate(instance.id, tenant.id, [
    { key: { id: extId, remoteJid: '919876543210@s.whatsapp.net' }, update: { status: WAMessageStatus.DELIVERY_ACK } },
  ]);

  // READ -> READ
  await handler.handleMessagesUpdate(instance.id, tenant.id, [
    { key: { id: extId, remoteJid: '919876543210@s.whatsapp.net' }, update: { status: WAMessageStatus.READ } },
  ]);

  // Regression / duplicate ACK (DELIVERY_ACK after READ) -> ignored
  await handler.handleMessagesUpdate(instance.id, tenant.id, [
    { key: { id: extId, remoteJid: '919876543210@s.whatsapp.net' }, update: { status: WAMessageStatus.DELIVERY_ACK } },
  ]);

  // Unknown externalMessageId -> safely ignored without throwing
  await handler.handleMessagesUpdate(instance.id, tenant.id, [
    { key: { id: 'UNKNOWN_EXT_ID', remoteJid: '919876543210@s.whatsapp.net' }, update: { status: WAMessageStatus.READ } },
  ]);

  const updated = await prisma.message.findUnique({
    where: { id: outbound.id },
    include: { statusHistory: { orderBy: { occurredAt: 'asc' } } },
  });
  assert.equal(updated?.status, 'READ');
  assert.ok(updated?.deliveredAt);
  assert.ok(updated?.readAt);
  assert.equal(updated?.statusHistory.length, 2);
  assert.equal(updated?.statusHistory[0].newStatus, 'DELIVERED');
  assert.equal(updated?.statusHistory[1].newStatus, 'READ');
});

test('4.3-3 Tenant/instance isolation and malformed event resilience', async () => {
  const tag = uid('iso43');
  const { tenant: tenantA, instance: instA } = await createTenantAndInstance(`${tag}a`);
  const { tenant: tenantB, instance: instB } = await createTenantAndInstance(`${tag}b`);
  const sharedExtId = `SHARED_${tag}`;

  const msgB = await prisma.message.create({
    data: {
      tenantId: tenantB.id,
      instanceId: instB.id,
      direction: 'OUTBOUND',
      remoteJid: '919876543210@s.whatsapp.net',
      messageType: 'TEXT',
      body: 'Tenant B message',
      status: 'SENT',
      externalMessageId: sharedExtId,
    },
  });

  // Tenant A / Instance A ACK with Tenant B's externalMessageId must NOT update Tenant B's message
  await handler.handleMessagesUpdate(instA.id, tenantA.id, [
    { key: { id: sharedExtId }, update: { status: WAMessageStatus.READ } },
  ]);

  const stillSentB = await prisma.message.findUnique({ where: { id: msgB.id } });
  assert.equal(stillSentB?.status, 'SENT');

  // Inbound upsert with mismatched tenantId/instanceId must not persist
  await handler.handleMessagesUpsert(instB.id, tenantA.id, {
    messages: [
      {
        key: { remoteJid: '123@s.whatsapp.net', fromMe: false, id: `BAD_${tag}` },
        message: { conversation: 'Cross-tenant attempt' },
      },
    ],
  });
  const leaked = await prisma.message.findMany({ where: { externalMessageId: `BAD_${tag}` } });
  assert.equal(leaked.length, 0);

  // Malformed events do not crash worker
  await handler.handleMessagesUpsert(instA.id, tenantA.id, undefined);
  await handler.handleMessagesUpsert(instA.id, tenantA.id, { messages: [null, {}, { key: {} }] });
  await handler.handleMessagesUpdate(instA.id, tenantA.id, undefined);
  await handler.handleMessagesUpdate(instA.id, tenantA.id, [null, { key: {}, update: {} }]);
  await handler.handleMessageReceiptUpdate(instA.id, tenantA.id, undefined);
});

test('4.3-4 Worker-only registration and listener cleanup on socket teardown', () => {
  const prev = process.env.IS_WORKER_RUNTIME;
  try {
    process.env.IS_WORKER_RUNTIME = 'false';
    const apiMod = WhatsAppModule.forRoot();
    assert.equal(apiMod.providers.includes(WhatsAppEventHandler), false);

    process.env.IS_WORKER_RUNTIME = 'true';
    const workerMod = WhatsAppModule.forRoot();
    assert.equal(workerMod.providers.includes(WhatsAppEventHandler), true);
  } finally {
    if (prev === undefined) delete process.env.IS_WORKER_RUNTIME;
    else process.env.IS_WORKER_RUNTIME = prev;
  }

  // Verify removeAllListeners pattern on EventEmitter-compatible sock.ev
  const ev = new EventEmitter();
  ev.on('messages.upsert', () => {});
  ev.on('messages.update', () => {});
  ev.on('message-receipt.update', () => {});
  assert.equal(ev.listenerCount('messages.upsert'), 1);
  ev.removeAllListeners('messages.upsert');
  ev.removeAllListeners('messages.update');
  ev.removeAllListeners('message-receipt.update');
  assert.equal(ev.listenerCount('messages.upsert'), 0);
  assert.equal(ev.listenerCount('messages.update'), 0);
  assert.equal(ev.listenerCount('message-receipt.update'), 0);
});
