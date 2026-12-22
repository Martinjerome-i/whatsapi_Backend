import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { prisma, uid, randomInstanceCode, TestTracker } from './helpers/db-test-harness.mjs';

after(async () => {
  await prisma.$disconnect();
});

test('10.1 WhatsappAuthState composite PK prevents duplicate (instanceId, keyType, keyId)', async () => {
  const tracker = new TestTracker();
  try {
    const tag = uid('authst');
    const tenant = await prisma.tenant.create({ data: { name: 'AuthState', slug: `as-${tag}` } });
    tracker.tenantIds.push(tenant.id);

    const inst = await prisma.whatsappInstance.create({
      data: { tenantId: tenant.id, instanceCode: randomInstanceCode(), name: 'Auth Inst' },
    });
    tracker.instanceIds.push(inst.id);

    await prisma.whatsappAuthState.create({
      data: {
        instanceId: inst.id,
        keyType: 'pre-key',
        keyId: '1',
        dataEncrypted: 'v1:iv:tag:pk1',
        keyVersion: 1,
      },
    });
    tracker.authStates.push({ instanceId: inst.id, keyType: 'pre-key', keyId: '1' });

    await assert.rejects(
      () =>
        prisma.whatsappAuthState.create({
          data: {
            instanceId: inst.id,
            keyType: 'pre-key',
            keyId: '1',
            dataEncrypted: 'v1:iv:tag:dup',
            keyVersion: 1,
          },
        }),
      (err) => err.code === 'P2002',
    );

    // Different keyId for same instanceId & keyType succeeds
    await prisma.whatsappAuthState.create({
      data: {
        instanceId: inst.id,
        keyType: 'pre-key',
        keyId: '2',
        dataEncrypted: 'v1:iv:tag:pk2',
        keyVersion: 1,
      },
    });
    tracker.authStates.push({ instanceId: inst.id, keyType: 'pre-key', keyId: '2' });
  } finally {
    await tracker.cleanup();
  }
});
