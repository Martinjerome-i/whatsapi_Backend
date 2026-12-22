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

test('1.1 Register creates User, Tenant(OWNER), AuthSession, sets HttpOnly cookie, and hides secrets', async () => {
  const tag = uid('reg');
  const email = `Mixed_${tag}@Example.COM`;
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: {
      email,
      password: 'StrongPassword!123',
      fullName: 'Test Owner',
      workspaceName: `WS ${tag}`,
    },
  });

  assert.equal(res.statusCode, 201);
  const body = res.json();
  assert.equal(body.user.email, email.toLowerCase());
  assert.equal(body.user.passwordHash, undefined);
  assert.equal(body.refreshToken, undefined);
  assert.ok(body.accessToken);
  assert.equal(body.tenant.role, 'OWNER');

  createdUserIds.push(body.user.id);
  createdTenantIds.push(body.tenant.id);

  const cookie = extractCookie(res.headers['set-cookie'], 'refreshToken');
  assert.ok(cookie);
  assert.ok(cookie.value.length > 20);
  assert.match(cookie.rawHeader, /HttpOnly/i);
  assert.match(cookie.rawHeader, /Path=\/auth/i);

  const expectedHash = createHash('sha256').update(cookie.value).digest('hex');
  const dbSession = await prisma.authSession.findUnique({
    where: { refreshTokenHash: expectedHash },
  });
  assert.ok(dbSession);
  assert.equal(dbSession.userId, body.user.id);
});

test('1.2 Register rejects case-insensitive duplicate email with 409', async () => {
  const tag = uid('dup');
  const r1 = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: {
      email: `Dup_${tag}@Example.com`,
      password: 'StrongPassword!123',
      fullName: 'First User',
    },
  });
  assert.equal(r1.statusCode, 201);
  const b1 = r1.json();
  createdUserIds.push(b1.user.id);
  createdTenantIds.push(b1.tenant.id);

  const r2 = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: {
      email: `dup_${tag}@example.com`,
      password: 'StrongPassword!123',
      fullName: 'Second User',
    },
  });
  assert.equal(r2.statusCode, 409);
});

test('1.3 Register rejects weak password with 400', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: {
      email: `${uid('weak')}@example.com`,
      password: 'weak',
      fullName: 'Weak User',
    },
  });
  assert.equal(res.statusCode, 400);
});
