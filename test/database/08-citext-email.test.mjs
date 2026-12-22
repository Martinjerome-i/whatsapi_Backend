import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { prisma, uid, TestTracker } from './helpers/db-test-harness.mjs';

after(async () => {
  await prisma.$disconnect();
});

test('8.1 citext User.email enforces case-insensitive uniqueness and lookup', async () => {
  const tracker = new TestTracker();
  try {
    const tag = uid('ci');
    const user = await prisma.user.create({
      data: { email: `MixedCase_${tag}@Example.COM`, passwordHash: 'h', fullName: 'Citext User' },
    });
    tracker.userIds.push(user.id);

    const found = await prisma.user.findUnique({
      where: { email: `mixedcase_${tag}@example.com` },
    });
    assert.equal(found?.id, user.id);

    await assert.rejects(
      () =>
        prisma.user.create({
          data: { email: `MIXEDCASE_${tag}@EXAMPLE.COM`, passwordHash: 'h', fullName: 'Dup' },
        }),
      (err) => err.code === 'P2002',
    );
  } finally {
    await tracker.cleanup();
  }
});
