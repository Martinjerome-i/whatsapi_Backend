import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { JwtService } from '@nestjs/jwt';
import {
  prisma,
  uid,
  createTestApp,
  cleanupUsersByIds,
} from './helpers/auth-test-harness.mjs';

let app;
const jwt = new JwtService();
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

test('3.1 JWT guard accepts valid token and rejects missing, expired, bad-signature, and bad-alg tokens', async () => {
  const tag = uid('jwt');
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `${tag}@example.com`, password: 'StrongPassword!123', fullName: 'JWT User' },
  });
  assert.equal(reg.statusCode, 201);
  const { user, tenant, accessToken } = reg.json();
  createdUserIds.push(user.id);
  createdTenantIds.push(tenant.id);

  // Valid token
  const me = await app.inject({
    method: 'GET',
    url: '/auth/me',
    headers: { authorization: `Bearer ${accessToken}` },
  });
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().user.id, user.id);

  // Missing token
  const missing = await app.inject({ method: 'GET', url: '/auth/me' });
  assert.equal(missing.statusCode, 401);

  // Invalid signature
  const badSig = await jwt.signAsync(
    { sub: user.id, sid: '00000000-0000-0000-0000-000000000000' },
    { secret: 'wrong-secret-key-1234567890123456', algorithm: 'HS256' },
  );
  const badSigRes = await app.inject({
    method: 'GET',
    url: '/auth/me',
    headers: { authorization: `Bearer ${badSig}` },
  });
  assert.equal(badSigRes.statusCode, 401);

  // Expired token
  const expired = await jwt.signAsync(
    { sub: user.id, sid: '00000000-0000-0000-0000-000000000000' },
    {
      secret: process.env.JWT_ACCESS_SECRET,
      algorithm: 'HS256',
      expiresIn: -10,
      issuer: process.env.JWT_ISSUER || 'whatsapi-backend',
      audience: process.env.JWT_AUDIENCE || 'whatsapi-frontend',
    },
  );
  const expRes = await app.inject({
    method: 'GET',
    url: '/auth/me',
    headers: { authorization: `Bearer ${expired}` },
  });
  assert.equal(expRes.statusCode, 401);

  // Disallowed algorithm (HS512)
  const wrongAlg = await jwt.signAsync(
    { sub: user.id, sid: '00000000-0000-0000-0000-000000000000' },
    {
      secret: process.env.JWT_ACCESS_SECRET,
      algorithm: 'HS512',
      expiresIn: 60,
      issuer: process.env.JWT_ISSUER || 'whatsapi-backend',
      audience: process.env.JWT_AUDIENCE || 'whatsapi-frontend',
    },
  );
  const algRes = await app.inject({
    method: 'GET',
    url: '/auth/me',
    headers: { authorization: `Bearer ${wrongAlg}` },
  });
  assert.equal(algRes.statusCode, 401);
});
