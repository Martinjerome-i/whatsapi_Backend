import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { prisma, uid, TestTracker } from './helpers/db-test-harness.mjs';

after(async () => {
  await prisma.$disconnect();
});

test('6.1 Successful transaction commits all records; failed transaction rolls back cleanly', async () => {
  const tracker = new TestTracker();
  try {
    const tag = uid('tx');

    // 1. Successful multi-record transaction
    const res = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: { email: `${tag}@example.test`, passwordHash: 'h', fullName: 'TX User' },
      });
      const tenant = await tx.tenant.create({
        data: { name: `TX Tenant ${tag}`, slug: `tx-${tag}` },
      });
      const mem = await tx.tenantMembership.create({
        data: { tenantId: tenant.id, userId: user.id, role: 'OWNER' },
      });
      return { user, tenant, mem };
    });
    tracker.userIds.push(res.user.id);
    tracker.tenantIds.push(res.tenant.id);
    tracker.membershipIds.push(res.mem.id);
    assert.equal(res.mem.role, 'OWNER');

    // 2. Intentional failure inside transaction rolls back User & Tenant
    const failTag = uid('txfail');
    await assert.rejects(
      () =>
        prisma.$transaction(async (tx) => {
          await tx.user.create({
            data: { email: `${failTag}@example.test`, passwordHash: 'h', fullName: 'Should Rollback' },
          });
          await tx.tenant.create({
            data: { name: 'Should Rollback', slug: `txfail-${failTag}` },
          });
          throw new Error('INTENTIONAL_ROLLBACK');
        }),
      /INTENTIONAL_ROLLBACK/,
    );

    assert.equal(
      await prisma.user.findUnique({ where: { email: `${failTag}@example.test` } }),
      null,
    );
    assert.equal(
      await prisma.tenant.findUnique({ where: { slug: `txfail-${failTag}` } }),
      null,
    );

    // 3. Unique constraint failure inside transaction rolls back earlier writes
    const dupTag = uid('txdup');
    await assert.rejects(
      () =>
        prisma.$transaction(async (tx) => {
          await tx.user.create({
            data: { email: `${dupTag}@example.test`, passwordHash: 'h', fullName: 'Dup Rollback' },
          });
          // Duplicate slug from res.tenant.slug
          await tx.tenant.create({
            data: { name: 'Dup Slug', slug: res.tenant.slug },
          });
        }),
      (err) => err.code === 'P2002',
    );

    assert.equal(
      await prisma.user.findUnique({ where: { email: `${dupTag}@example.test` } }),
      null,
    );
  } finally {
    await tracker.cleanup();
  }
});
