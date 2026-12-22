import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { prisma, createTestApp } from './helpers/auth-test-harness.mjs';

let app;

before(async () => {
  app = await createTestApp();
});

after(async () => {
  await app.close();
  await prisma.$disconnect();
});

test('5.1 CORS rejects unauthorized Origin and /auth/refresh rejects unauthorized Origin with 403', async () => {
  const corsRes = await app.inject({
    method: 'OPTIONS',
    url: '/auth/login',
    headers: {
      origin: 'https://evil.example.com',
      'access-control-request-method': 'POST',
    },
  });
  assert.equal(corsRes.headers['access-control-allow-origin'], undefined);

  const originRes = await app.inject({
    method: 'POST',
    url: '/auth/refresh',
    headers: {
      origin: 'https://evil.example.com',
    },
  });
  assert.equal(originRes.statusCode, 403);
});
