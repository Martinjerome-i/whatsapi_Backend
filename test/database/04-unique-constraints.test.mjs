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

test('4.1 Unique constraints enforce uniqueness and NULLS DISTINCT allows multiple NULL externalMessageId', async () => {
  const tracker = new TestTracker();
  try {
    const tag = uid('uniq');

    const user = await prisma.user.create({
      data: { email: `CaseTest_${tag}@Example.com`, passwordHash: 'h', fullName: 'U1' },
    });
    tracker.userIds.push(user.id);

    await assert.rejects(
      () =>
        prisma.user.create({
          data: { email: `casetest_${tag}@example.com`, passwordHash: 'h', fullName: 'U2' },
        }),
      (err) => err.code === 'P2002',
    );

    const tenant = await prisma.tenant.create({ data: { name: 'T1', slug: `slug-${tag}` } });
    tracker.tenantIds.push(tenant.id);

    await assert.rejects(
      () => prisma.tenant.create({ data: { name: 'T2', slug: `slug-${tag}` } }),
      (err) => err.code === 'P2002',
    );

    const mem = await prisma.tenantMembership.create({
      data: { tenantId: tenant.id, userId: user.id, role: 'OWNER' },
    });
    tracker.membershipIds.push(mem.id);

    await assert.rejects(
      () =>
        prisma.tenantMembership.create({
          data: { tenantId: tenant.id, userId: user.id, role: 'ADMIN' },
        }),
      (err) => err.code === 'P2002',
    );

    const code = randomInstanceCode();
    const inst = await prisma.whatsappInstance.create({
      data: { tenantId: tenant.id, instanceCode: code, name: 'Inst 1' },
    });
    tracker.instanceIds.push(inst.id);

    await assert.rejects(
      () =>
        prisma.whatsappInstance.create({
          data: { tenantId: tenant.id, instanceCode: code, name: 'Inst 2' },
        }),
      (err) => err.code === 'P2002',
    );

    const hash = randomSha256Hex();
    const tok = await prisma.apiToken.create({
      data: {
        tenantId: tenant.id,
        name: 'T1',
        tokenPrefix: 'wa_live_1',
        tokenHash: hash,
        scopes: [],
      },
    });
    tracker.apiTokenIds.push(tok.id);

    await assert.rejects(
      () =>
        prisma.apiToken.create({
          data: {
            tenantId: tenant.id,
            name: 'T2',
            tokenPrefix: 'wa_live_2',
            tokenHash: hash,
            scopes: [],
          },
        }),
      (err) => err.code === 'P2002',
    );

    // Outbound idempotencyKey uniqueness
    const m1 = await prisma.message.create({
      data: {
        tenantId: tenant.id,
        instanceId: inst.id,
        direction: 'OUTBOUND',
        remoteJid: '919111111111@s.whatsapp.net',
        status: 'QUEUED',
        idempotencyKey: `idem-${tag}`,
        externalMessageId: null,
      },
    });
    tracker.messageIds.push(m1.id);

    await assert.rejects(
      () =>
        prisma.message.create({
          data: {
            tenantId: tenant.id,
            instanceId: inst.id,
            direction: 'OUTBOUND',
            remoteJid: '919111111111@s.whatsapp.net',
            status: 'QUEUED',
            idempotencyKey: `idem-${tag}`,
          },
        }),
      (err) => err.code === 'P2002',
    );

    // NULLS DISTINCT: second queued message with externalMessageId = null must succeed
    const m2 = await prisma.message.create({
      data: {
        tenantId: tenant.id,
        instanceId: inst.id,
        direction: 'OUTBOUND',
        remoteJid: '919222222222@s.whatsapp.net',
        status: 'QUEUED',
        idempotencyKey: null,
        externalMessageId: null,
      },
    });
    tracker.messageIds.push(m2.id);

    // Inbound externalMessageId deduplication
    const m3 = await prisma.message.create({
      data: {
        tenantId: tenant.id,
        instanceId: inst.id,
        direction: 'INBOUND',
        remoteJid: '919333333333@s.whatsapp.net',
        status: 'RECEIVED',
        externalMessageId: `EXT_${tag}`,
      },
    });
    tracker.messageIds.push(m3.id);

    await assert.rejects(
      () =>
        prisma.message.create({
          data: {
            tenantId: tenant.id,
            instanceId: inst.id,
            direction: 'INBOUND',
            remoteJid: '919333333333@s.whatsapp.net',
            status: 'RECEIVED',
            externalMessageId: `EXT_${tag}`,
          },
        }),
      (err) => err.code === 'P2002',
    );

    // UsageRecord (instanceId, usageDate) uniqueness
    const d = new Date('2026-12-21T00:00:00.000Z');
    const u1 = await prisma.usageRecord.create({
      data: { tenantId: tenant.id, instanceId: inst.id, usageDate: d },
    });
    tracker.usageRecordIds.push(u1.id);

    await assert.rejects(
      () =>
        prisma.usageRecord.create({
          data: { tenantId: tenant.id, instanceId: inst.id, usageDate: d },
        }),
      (err) => err.code === 'P2002',
    );
  } finally {
    await tracker.cleanup();
  }
});
