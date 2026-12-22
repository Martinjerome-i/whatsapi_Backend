import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  prisma,
  uid,
  randomInstanceCode,
  randomSha256Hex,
  TestTracker,
} from './helpers/db-test-harness.mjs';

after(async () => {
  await prisma.$disconnect();
});

test('3.1 All 6 composite foreign keys reject cross-tenant references at PostgreSQL level', async () => {
  const tracker = new TestTracker();
  try {
    const tagA = uid('isoA');
    const tagB = uid('isoB');

    const tenantA = await prisma.tenant.create({ data: { name: `Tenant A ${tagA}`, slug: `ta-${tagA}` } });
    const tenantB = await prisma.tenant.create({ data: { name: `Tenant B ${tagB}`, slug: `tb-${tagB}` } });
    tracker.tenantIds.push(tenantA.id, tenantB.id);

    const instA = await prisma.whatsappInstance.create({
      data: { tenantId: tenantA.id, instanceCode: randomInstanceCode(), name: 'Inst A' },
    });
    const instB = await prisma.whatsappInstance.create({
      data: { tenantId: tenantB.id, instanceCode: randomInstanceCode(), name: 'Inst B' },
    });
    tracker.instanceIds.push(instA.id, instB.id);

    const msgB = await prisma.message.create({
      data: {
        tenantId: tenantB.id,
        instanceId: instB.id,
        direction: 'OUTBOUND',
        remoteJid: '919000000000@s.whatsapp.net',
        status: 'QUEUED',
      },
    });
    tracker.messageIds.push(msgB.id);

    const webhookB = await prisma.webhook.create({
      data: {
        tenantId: tenantB.id,
        instanceId: instB.id,
        name: 'Webhook B',
        url: 'https://example.test/b',
        secretEncrypted: 'v1:iv:tag:b',
        events: ['MESSAGE_RECEIVED'],
      },
    });
    tracker.webhookIds.push(webhookB.id);

    // 1. Tenant A ApiToken -> Tenant B Instance
    await assert.rejects(
      () =>
        prisma.apiToken.create({
          data: {
            tenantId: tenantA.id,
            instanceId: instB.id,
            name: 'Cross Token',
            tokenPrefix: 'wa_live_x',
            tokenHash: randomSha256Hex(),
            scopes: ['messages:send'],
          },
        }),
      (err) => err.code === 'P2003',
    );

    // 2. Tenant A Webhook -> Tenant B Instance
    await assert.rejects(
      () =>
        prisma.webhook.create({
          data: {
            tenantId: tenantA.id,
            instanceId: instB.id,
            name: 'Cross Webhook',
            url: 'https://example.test/cross',
            secretEncrypted: 'v1:iv:tag:x',
            events: ['MESSAGE_SENT'],
          },
        }),
      (err) => err.code === 'P2003',
    );

    // 3. Tenant A Message -> Tenant B Instance
    await assert.rejects(
      () =>
        prisma.message.create({
          data: {
            tenantId: tenantA.id,
            instanceId: instB.id,
            direction: 'OUTBOUND',
            remoteJid: '919000000001@s.whatsapp.net',
            status: 'QUEUED',
          },
        }),
      (err) => err.code === 'P2003',
    );

    // 4. Tenant A UsageRecord -> Tenant B Instance
    await assert.rejects(
      () =>
        prisma.usageRecord.create({
          data: {
            tenantId: tenantA.id,
            instanceId: instB.id,
            usageDate: new Date('2026-12-21T00:00:00.000Z'),
          },
        }),
      (err) => err.code === 'P2003',
    );

    // 5. Tenant A MessageStatusHistory -> Tenant B Message
    await assert.rejects(
      () =>
        prisma.messageStatusHistory.create({
          data: {
            tenantId: tenantA.id,
            messageId: msgB.id,
            previousStatus: null,
            newStatus: 'QUEUED',
            source: 'API',
          },
        }),
      (err) => err.code === 'P2003',
    );

    // 6. Tenant A WebhookDelivery -> Tenant B Webhook
    await assert.rejects(
      () =>
        prisma.webhookDelivery.create({
          data: {
            tenantId: tenantA.id,
            webhookId: webhookB.id,
            eventType: 'MESSAGE_SENT',
            idempotencyKey: `cross-${tagA}`,
            payload: { ok: false },
          },
        }),
      (err) => err.code === 'P2003',
    );
  } finally {
    await tracker.cleanup();
  }
});
