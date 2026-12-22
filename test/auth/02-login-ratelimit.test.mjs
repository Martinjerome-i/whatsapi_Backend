import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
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

test('2.1 Login succeeds with valid credentials, returns generic 401 on wrong/unknown, and enforces rate limit', async () => {
  const tag = uid('login');
  const email = `${tag}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'ValidPassword!123', fullName: 'Login User' },
  });
  assert.equal(reg.statusCode, 201);
  createdUserIds.push(reg.json().user.id);
  createdTenantIds.push(reg.json().tenant.id);

  // Valid login
  const ok = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email: email.toUpperCase(), password: 'ValidPassword!123' },
  });
  assert.equal(ok.statusCode, 200);
  const okBody = ok.json();
  assert.ok(okBody.accessToken);
  assert.equal(okBody.user.passwordHash, undefined);
  assert.equal(okBody.refreshToken, undefined);
  assert.equal(okBody.tenants.length, 1);
  assert.ok(extractCookie(ok.headers['set-cookie'], 'refreshToken'));

  // Wrong password
  const wrong = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: 'WrongPassword!123' },
  });
  assert.equal(wrong.statusCode, 401);

  // Unknown email -> identical generic message
  const unknown = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email: `nobody_${tag}@example.com`, password: 'WrongPassword!123' },
  });
  assert.equal(unknown.statusCode, 401);
  assert.equal(wrong.json().message, unknown.json().message);

  // Rate limit on POST /auth/login (limit = 5 per 60s; 3 already used above -> 4, 5 succeed/401, 6th returns 429)
  await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password: 'x' } });
  await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password: 'x' } });
  const limited = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { email, password: 'x' },
  });
  assert.equal(limited.statusCode, 429);
});
