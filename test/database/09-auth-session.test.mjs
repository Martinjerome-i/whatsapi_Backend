import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { prisma, uid, randomSha256Hex, TestTracker } from './helpers/db-test-harness.mjs';

after(async () => {
  await prisma.$disconnect();
});

test('9.1 AuthSession supports tokenFamilyId rotation chain and family revocation', async () => {
  const tracker = new TestTracker();
  try {
    const tag = uid('sess');
    const user = await prisma.user.create({
      data: { email: `${tag}@example.test`, passwordHash: 'h', fullName: 'Session User' },
    });
    tracker.userIds.push(user.id);

    const familyId = randomUUID();
    const s1 = await prisma.authSession.create({
      data: {
        userId: user.id,
        tokenFamilyId: familyId,
        refreshTokenHash: randomSha256Hex(),
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });
    const s2 = await prisma.authSession.create({
      data: {
        userId: user.id,
        tokenFamilyId: familyId,
        refreshTokenHash: randomSha256Hex(),
        expiresAt: new Date(Date.now() + 7200_000),
      },
    });
    tracker.authSessionIds.push(s1.id, s2.id);

    await prisma.authSession.update({
      where: { id: s1.id },
      data: { revokedAt: new Date(), replacedBySessionId: s2.id },
    });

    const familyRevoke = await prisma.authSession.updateMany({
      where: { tokenFamilyId: familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    assert.equal(familyRevoke.count, 1);

    const s2After = await prisma.authSession.findUnique({ where: { id: s2.id } });
    assert.ok(s2After.revokedAt instanceof Date);
  } finally {
    await tracker.cleanup();
  }
});
