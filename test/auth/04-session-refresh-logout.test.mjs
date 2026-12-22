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

test('4.1 Refresh, expired/revoked session rejection, logout, and logout-all', async () => {
  const tag = uid('sess');
  const email = `${tag}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'StrongPassword!123', fullName: 'Session User' },
  });
  assert.equal(reg.statusCode, 201);
  const { user, tenant } = reg.json();
  createdUserIds.push(user.id);
  createdTenantIds.push(tenant.id);

  const cookie1 = extractCookie(reg.headers['set-cookie'], 'refreshToken');
  assert.ok(cookie1);

  // Valid refresh (rotates cookie1 -> rotatedCookie)
  const refOk = await app.inject({
    method: 'POST',
    url: '/auth/refresh',
    headers: { cookie: `refreshToken=${cookie1.value}` },
  });
  assert.equal(refOk.statusCode, 200);
  assert.ok(refOk.json().accessToken);
  const rotatedCookie = extractCookie(refOk.headers['set-cookie'], 'refreshToken');
  assert.ok(rotatedCookie);
  assert.notEqual(rotatedCookie.value, cookie1.value);

  // Invalid refresh token
  const refBad = await app.inject({
    method: 'POST',
    url: '/auth/refresh',
    headers: { cookie: 'refreshToken=invalid-token-value' },
  });
  assert.equal(refBad.statusCode, 401);

  // Logout clears cookie and revokes rotated session
  const out = await app.inject({
    method: 'POST',
    url: '/auth/logout',
    headers: { cookie: `refreshToken=${rotatedCookie.value}` },
  });
  assert.equal(out.statusCode, 200);
  const clearedCookie = extractCookie(out.headers['set-cookie'], 'refreshToken');
  assert.equal(clearedCookie?.value, '');

  const refAfterOut = await app.inject({
    method: 'POST',
    url: '/auth/refresh',
    headers: { cookie: `refreshToken=${rotatedCookie.value}` },
  });
  assert.equal(refAfterOut.statusCode, 401);

  // Login again -> test expired session & logout-all
  const loginRes = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: 'StrongPassword!123' },
  });
  assert.equal(loginRes.statusCode, 200);
  const access2 = loginRes.json().accessToken;
  const cookie2 = extractCookie(loginRes.headers['set-cookie'], 'refreshToken');

  const outAll = await app.inject({
    method: 'POST',
    url: '/auth/logout-all',
    headers: { authorization: `Bearer ${access2}` },
  });
  assert.equal(outAll.statusCode, 200);
  assert.equal(outAll.json().revokedCount, 1);

  // Access token tied to revoked session is now rejected
  const meAfter = await app.inject({
    method: 'GET',
    url: '/auth/me',
    headers: { authorization: `Bearer ${access2}` },
  });
  assert.equal(meAfter.statusCode, 401);

  // Expired session check
  const loginRes2 = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: 'StrongPassword!123' },
  });
  const cookie3 = extractCookie(loginRes2.headers['set-cookie'], 'refreshToken');
  const hash3 = createHash('sha256').update(cookie3.value).digest('hex');
  await prisma.authSession.update({
    where: { refreshTokenHash: hash3 },
    data: { expiresAt: new Date(Date.now() - 1000) },
  });
  const refExp = await app.inject({
    method: 'POST',
    url: '/auth/refresh',
    headers: { cookie: `refreshToken=${cookie3.value}` },
  });
  assert.equal(refExp.statusCode, 401);
});
