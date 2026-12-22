import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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

test('2.1 Full CRUD across all 14 Prisma models with JSON, arrays, UUIDs, dates, and nullables', async () => {
  const tracker = new TestTracker();
  try {
    const tag = uid('crud');

    const user = await prisma.user.create({
      data: {
        email: `${tag}@example.test`,
        passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$test',
        fullName: 'CRUD Test User',
      },
    });
    tracker.userIds.push(user.id);
    assert.ok(user.id);

    const tenant = await prisma.tenant.create({
      data: { name: `Tenant ${tag}`, slug: `tenant-${tag}`, planTier: 'PRO' },
    });
    tracker.tenantIds.push(tenant.id);

    const membership = await prisma.tenantMembership.create({
      data: { tenantId: tenant.id, userId: user.id, role: 'OWNER' },
    });
    tracker.membershipIds.push(membership.id);

    const session = await prisma.authSession.create({
      data: {
        userId: user.id,
        tokenFamilyId: randomUUID(),
        refreshTokenHash: randomSha256Hex(),
        ipAddress: '127.0.0.1',
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });
    tracker.authSessionIds.push(session.id);

    const instance = await prisma.whatsappInstance.create({
      data: {
        tenantId: tenant.id,
        instanceCode: randomInstanceCode(),
        name: `Instance ${tag}`,
        status: 'AUTHORIZED',
        phoneNumber: '919876543210',
        metadata: { platform: 'baileys', version: 7 },
      },
    });
    tracker.instanceIds.push(instance.id);
    assert.deepEqual(instance.metadata, { platform: 'baileys', version: 7 });

    const token = await prisma.apiToken.create({
      data: {
        tenantId: tenant.id,
        instanceId: instance.id,
        createdByUserId: user.id,
        name: 'Primary Key',
        tokenPrefix: 'wa_live_test',
        tokenHash: randomSha256Hex(),
        scopes: ['messages:send', 'instances:read'],
      },
    });
    tracker.apiTokenIds.push(token.id);
    assert.deepEqual(token.scopes, ['messages:send', 'instances:read']);

    const msg = await prisma.message.create({
      data: {
        tenantId: tenant.id,
        instanceId: instance.id,
        direction: 'OUTBOUND',
        remoteJid: '919876543210@s.whatsapp.net',
        messageType: 'DOCUMENT',
        body: 'Invoice attached',
        mediaKey: `tenants/${tenant.id}/instances/${instance.id}/inv.pdf`,
        mediaName: 'inv.pdf',
        mediaMime: 'application/pdf',
        mediaSizeBytes: 12345,
        status: 'QUEUED',
        idempotencyKey: `idem-${tag}`,
        metadata: { campaign: 'test' },
      },
    });
    tracker.messageIds.push(msg.id);

    const updatedMsg = await prisma.message.update({
      where: { id: msg.id },
      data: { status: 'SENT', externalMessageId: `WA_${tag}`, sentAt: new Date() },
    });
    assert.equal(updatedMsg.status, 'SENT');

    const hist = await prisma.messageStatusHistory.create({
      data: {
        tenantId: tenant.id,
        messageId: msg.id,
        previousStatus: 'QUEUED',
        newStatus: 'SENT',
        source: 'WORKER',
      },
    });
    tracker.messageStatusHistoryIds.push(hist.id);

    const webhook = await prisma.webhook.create({
      data: {
        tenantId: tenant.id,
        instanceId: instance.id,
        name: 'Main Webhook',
        url: 'https://example.test/hook',
        secretEncrypted: 'v1:iv:tag:cipher',
        events: ['MESSAGE_RECEIVED', 'MESSAGE_SENT'],
      },
    });
    tracker.webhookIds.push(webhook.id);
    assert.deepEqual(webhook.events, ['MESSAGE_RECEIVED', 'MESSAGE_SENT']);

    const delivery = await prisma.webhookDelivery.create({
      data: {
        tenantId: tenant.id,
        webhookId: webhook.id,
        eventType: 'MESSAGE_SENT',
        idempotencyKey: `wh-${tag}`,
        payload: { messageId: msg.id },
        status: 'SUCCESS',
        httpStatus: 200,
        attemptCount: 1,
        deliveredAt: new Date(),
      },
    });
    tracker.webhookDeliveryIds.push(delivery.id);

    const authState = await prisma.whatsappAuthState.create({
      data: {
        instanceId: instance.id,
        keyType: 'creds',
        keyId: 'default',
        dataEncrypted: 'v1:iv:tag:creds_cipher',
        keyVersion: 1,
      },
    });
    tracker.authStates.push({
      instanceId: authState.instanceId,
      keyType: authState.keyType,
      keyId: authState.keyId,
    });

    const usage = await prisma.usageRecord.create({
      data: {
        tenantId: tenant.id,
        instanceId: instance.id,
        usageDate: new Date('2026-12-21T00:00:00.000Z'),
        messagesSent: 1,
        mediaBytes: BigInt(12345),
      },
    });
    tracker.usageRecordIds.push(usage.id);
    assert.equal(usage.mediaBytes, BigInt(12345));

    const audit = await prisma.auditLog.create({
      data: {
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: 'USER',
        action: 'instance.created',
        entityType: 'WhatsappInstance',
        entityId: instance.id,
        metadata: { name: instance.name },
      },
    });
    tracker.auditLogIds.push(audit.id);

    const settingKey = `test_setting_${tag}`;
    const setting = await prisma.appSetting.create({
      data: {
        key: settingKey,
        value: { maintenance: false },
        description: 'Test setting',
      },
    });
    tracker.appSettingKeys.push(setting.key);
    const updatedSetting = await prisma.appSetting.update({
      where: { key: settingKey },
      data: { value: { maintenance: true } },
    });
    assert.deepEqual(updatedSetting.value, { maintenance: true });

    const fetchedInstance = await prisma.whatsappInstance.findUnique({
      where: { id: instance.id },
      include: { tenant: true, messages: true, webhooks: true, apiTokens: true },
    });
    assert.equal(fetchedInstance.tenant.id, tenant.id);
    assert.equal(fetchedInstance.messages.length, 1);
    assert.equal(fetchedInstance.webhooks.length, 1);
    assert.equal(fetchedInstance.apiTokens.length, 1);
  } finally {
    await tracker.cleanup();
  }
});
