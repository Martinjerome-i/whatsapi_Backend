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

test('5.1 Referential actions: Cascade, Restrict, SetNull, and Tenant delete behavior', async () => {
  const tracker = new TestTracker();
  try {
    const tag = uid('ref');

    const user = await prisma.user.create({
      data: { email: `${tag}@example.test`, passwordHash: 'h', fullName: 'Ref User' },
    });
    tracker.userIds.push(user.id);

    const tenant = await prisma.tenant.create({
      data: { name: `Ref Tenant ${tag}`, slug: `ref-${tag}` },
    });
    tracker.tenantIds.push(tenant.id);

    const mem = await prisma.tenantMembership.create({
      data: { tenantId: tenant.id, userId: user.id, role: 'OWNER' },
    });
    tracker.membershipIds.push(mem.id);

    const sess = await prisma.authSession.create({
      data: {
        userId: user.id,
        tokenFamilyId: randomUUID(),
        refreshTokenHash: randomSha256Hex(),
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });
    tracker.authSessionIds.push(sess.id);

    const inst = await prisma.whatsappInstance.create({
      data: { tenantId: tenant.id, instanceCode: randomInstanceCode(), name: 'Ref Inst' },
    });
    tracker.instanceIds.push(inst.id);

    await prisma.whatsappAuthState.create({
      data: {
        instanceId: inst.id,
        keyType: 'creds',
        keyId: 'default',
        dataEncrypted: 'v1:iv:tag:c',
      },
    });
    tracker.authStates.push({ instanceId: inst.id, keyType: 'creds', keyId: 'default' });

    const tok = await prisma.apiToken.create({
      data: {
        tenantId: tenant.id,
        instanceId: inst.id,
        createdByUserId: user.id,
        name: 'Ref Token',
        tokenPrefix: 'wa_live_ref',
        tokenHash: randomSha256Hex(),
        scopes: [],
      },
    });
    tracker.apiTokenIds.push(tok.id);

    const webhook = await prisma.webhook.create({
      data: {
        tenantId: tenant.id,
        instanceId: inst.id,
        name: 'Ref Webhook',
        url: 'https://example.test/ref',
        secretEncrypted: 'v1:iv:tag:w',
        events: ['MESSAGE_SENT'],
      },
    });
    tracker.webhookIds.push(webhook.id);

    const delivery = await prisma.webhookDelivery.create({
      data: {
        tenantId: tenant.id,
        webhookId: webhook.id,
        eventType: 'MESSAGE_SENT',
        idempotencyKey: `del-${tag}`,
        payload: { a: 1 },
      },
    });
    tracker.webhookDeliveryIds.push(delivery.id);

    const msg = await prisma.message.create({
      data: {
        tenantId: tenant.id,
        instanceId: inst.id,
        direction: 'OUTBOUND',
        remoteJid: '919444444444@s.whatsapp.net',
        status: 'QUEUED',
      },
    });
    tracker.messageIds.push(msg.id);

    const hist = await prisma.messageStatusHistory.create({
      data: {
        tenantId: tenant.id,
        messageId: msg.id,
        previousStatus: null,
        newStatus: 'QUEUED',
        source: 'API',
      },
    });
    tracker.messageStatusHistoryIds.push(hist.id);

    const audit = await prisma.auditLog.create({
      data: {
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: 'USER',
        action: 'test.action',
        entityType: 'Test',
      },
    });
    tracker.auditLogIds.push(audit.id);

    // 1. Deleting Message cascades to MessageStatusHistory
    await prisma.message.delete({ where: { id: msg.id } });
    assert.equal(await prisma.messageStatusHistory.findUnique({ where: { id: hist.id } }), null);

    // 2. Deleting WhatsappInstance is RESTRICTED while ApiToken or Webhook references it
    await assert.rejects(
      () => prisma.whatsappInstance.delete({ where: { id: inst.id } }),
      (err) => err.code === 'P2003',
    );

    // 3. Deleting Webhook cascades to WebhookDelivery
    await prisma.webhook.delete({ where: { id: webhook.id } });
    assert.equal(await prisma.webhookDelivery.findUnique({ where: { id: delivery.id } }), null);

    // 4. Delete ApiToken so WhatsappInstance can be deleted -> cascades to WhatsappAuthState
    await prisma.apiToken.delete({ where: { id: tok.id } });
    await prisma.whatsappInstance.delete({ where: { id: inst.id } });
    const remainingAuth = await prisma.whatsappAuthState.findMany({ where: { instanceId: inst.id } });
    assert.equal(remainingAuth.length, 0);

    // 5. Deleting User cascades to AuthSession & TenantMembership, and sets AuditLog.actorUserId = null
    //    (Re-create a token with createdByUserId = user.id first to verify ApiToken.createdByUser SetNull)
    const tok2 = await prisma.apiToken.create({
      data: {
        tenantId: tenant.id,
        createdByUserId: user.id,
        name: 'SetNull Token',
        tokenPrefix: 'wa_live_sn',
        tokenHash: randomSha256Hex(),
        scopes: [],
      },
    });
    tracker.apiTokenIds.push(tok2.id);

    await prisma.user.delete({ where: { id: user.id } });
    assert.equal(await prisma.authSession.findUnique({ where: { id: sess.id } }), null);
    assert.equal(await prisma.tenantMembership.findUnique({ where: { id: mem.id } }), null);
    const tok2After = await prisma.apiToken.findUnique({ where: { id: tok2.id } });
    const auditAfter = await prisma.auditLog.findUnique({ where: { id: audit.id } });
    assert.equal(tok2After.createdByUserId, null);
    assert.equal(auditAfter.actorUserId, null);

    // 6. Deleting Tenant cascades to remaining ApiToken & AuditLog
    await prisma.tenant.delete({ where: { id: tenant.id } });
    assert.equal(await prisma.apiToken.findUnique({ where: { id: tok2.id } }), null);
    assert.equal(await prisma.auditLog.findUnique({ where: { id: audit.id } }), null);
  } finally {
    await tracker.cleanup();
  }
});
