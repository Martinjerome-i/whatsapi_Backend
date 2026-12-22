import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  prisma,
  uid,
  createTestApp,
  extractCookie,
  cleanupUsersByIds,
} from './helpers/auth-test-harness.mjs';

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

test('6.1 Refresh rotation links replacedBySessionId, detects reuse, revokes only compromised family, and handles concurrency', async () => {
  const tag = uid('rot');
  const email = `${tag}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'StrongPassword!123', fullName: 'Rotation User' },
  });
  assert.equal(reg.statusCode, 201);
  const { user, tenant } = reg.json();
  createdUserIds.push(user.id);
  createdTenantIds.push(tenant.id);

  // Family 1 token A
  const tokenA = extractCookie(reg.headers['set-cookie'], 'refreshToken').value;
  const hashA = createHash('sha256').update(tokenA).digest('hex');
  const sessA = await prisma.authSession.findUnique({ where: { refreshTokenHash: hashA } });

  // Separate unrelated login -> Family 2
  const login2 = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: 'StrongPassword!123' },
  });
  assert.equal(login2.statusCode, 200);
  const family2Token = extractCookie(login2.headers['set-cookie'], 'refreshToken').value;

  // Rotate Family 1: A -> B
  const rot1 = await app.inject({
    method: 'POST',
    url: '/auth/refresh',
    headers: { cookie: `refreshToken=${tokenA}` },
  });
  assert.equal(rot1.statusCode, 200);
  const tokenB = extractCookie(rot1.headers['set-cookie'], 'refreshToken').value;
  assert.notEqual(tokenB, tokenA);

  const hashB = createHash('sha256').update(tokenB).digest('hex');
  const sessAAfter = await prisma.authSession.findUnique({ where: { id: sessA.id } });
  const sessB = await prisma.authSession.findUnique({ where: { refreshTokenHash: hashB } });
  assert.ok(sessAAfter.revokedAt);
  assert.equal(sessAAfter.replacedBySessionId, sessB.id);
  assert.equal(sessB.tokenFamilyId, sessA.tokenFamilyId);
  assert.equal(sessB.revokedAt, null);

  // Reuse detection: replay old tokenA -> revokes Family 1 (including tokenB) & clears cookie
  const reuse = await app.inject({
    method: 'POST',
    url: '/auth/refresh',
    headers: { cookie: `refreshToken=${tokenA}` },
  });
  assert.equal(reuse.statusCode, 401);
  assert.equal(extractCookie(reuse.headers['set-cookie'], 'refreshToken')?.value, '');

  const sessBAfterReuse = await prisma.authSession.findUnique({ where: { id: sessB.id } });
  assert.ok(sessBAfterReuse.revokedAt);

  // AuditLog recorded reuse
  const reuseAudit = await prisma.auditLog.findFirst({
    where: { actorUserId: user.id, action: 'auth.refresh_reuse_detected' },
  });
  assert.ok(reuseAudit);

  // Unrelated Family 2 remains active!
  const fam2Rot = await app.inject({
    method: 'POST',
    url: '/auth/refresh',
    headers: { cookie: `refreshToken=${family2Token}` },
  });
  assert.equal(fam2Rot.statusCode, 200);
  const fam2TokenNext = extractCookie(fam2Rot.headers['set-cookie'], 'refreshToken').value;

  // Concurrent refresh race on fam2TokenNext: exactly 1 succeeds, 1 fails
  const [c1, c2] = await Promise.all([
    app.inject({ method: 'POST', url: '/auth/refresh', headers: { cookie: `refreshToken=${fam2TokenNext}` } }),
    app.inject({ method: 'POST', url: '/auth/refresh', headers: { cookie: `refreshToken=${fam2TokenNext}` } }),
  ]);
  const statuses = [c1.statusCode, c2.statusCode].sort();
  assert.deepEqual(statuses, [200, 401]);
});
