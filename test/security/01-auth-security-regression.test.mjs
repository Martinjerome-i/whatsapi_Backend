import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { JwtService } from '@nestjs/jwt';
import {
  prisma,
  uid,
  createTestApp,
  cleanupUsersByIds,
} from '../auth/helpers/auth-test-harness.mjs';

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

test('1.1 JwtAuthGuard rejects non-UUID sub/sid claims with 401 (no 500 Prisma error) and rejects deleted/inactive users', async () => {
  const nonUuidToken = await jwt.signAsync(
    { sub: 'not-a-uuid', sid: 'also-not-a-uuid' },
    {
      secret: process.env.JWT_ACCESS_SECRET,
      algorithm: 'HS256',
      expiresIn: 60,
      issuer: process.env.JWT_ISSUER || 'whatsapi-backend',
      audience: process.env.JWT_AUDIENCE || 'whatsapi-frontend',
    },
  );
  const res = await app.inject({
    method: 'GET',
    url: '/auth/me',
    headers: { authorization: `Bearer ${nonUuidToken}` },
  });
  assert.equal(res.statusCode, 401);

  const tag = uid('sec');
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `${tag}@example.com`, password: 'StrongPassword!123', fullName: 'Sec User' },
  });
  const { user, tenant, accessToken } = reg.json();
  createdUserIds.push(user.id);
  createdTenantIds.push(tenant.id);

  await prisma.user.update({ where: { id: user.id }, data: { isActive: false } });
  const inactiveRes = await app.inject({
    method: 'GET',
    url: '/auth/me',
    headers: { authorization: `Bearer ${accessToken}` },
  });
  assert.equal(inactiveRes.statusCode, 401);
});

test('1.2 Referer origin validation rejects unauthorized Referer and change-password rejects identical password', async () => {
  const badRef = await app.inject({
    method: 'POST',
    url: '/auth/refresh',
    headers: { referer: 'https://evil.example.com/attack.html' },
  });
  assert.equal(badRef.statusCode, 403);

  const tag = uid('pwd');
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `${tag}@example.com`, password: 'StrongPassword!123', fullName: 'Pwd User' },
  });
  const { user, tenant, accessToken } = reg.json();
  createdUserIds.push(user.id);
  createdTenantIds.push(tenant.id);

  const samePwd = await app.inject({
    method: 'POST',
    url: '/auth/change-password',
    headers: { authorization: `Bearer ${accessToken}` },
    payload: { currentPassword: 'StrongPassword!123', newPassword: 'StrongPassword!123' },
  });
  assert.equal(samePwd.statusCode, 400);

  // Helmet headers + ValidationPipe forbidNonWhitelisted check
  const unknownProp = await app.inject({
    method: 'PATCH',
    url: '/users/me',
    headers: { authorization: `Bearer ${accessToken}` },
    payload: { fullName: 'Valid', role: 'OWNER' },
  });
  assert.equal(unknownProp.statusCode, 400);
  assert.equal(unknownProp.headers['x-content-type-options'], 'nosniff');
});

test('1.3 Membership revocation immediately blocks access and concurrent last-OWNER removal is prevented', async () => {
  const tag = uid('rev');
  const r1 = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `o1_${tag}@example.com`, password: 'StrongPassword!123', fullName: 'Owner 1' },
  });
  const r2 = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `o2_${tag}@example.com`, password: 'StrongPassword!123', fullName: 'Owner 2' },
  });
  const u1 = r1.json();
  const u2 = r2.json();
  createdUserIds.push(u1.user.id, u2.user.id);
  createdTenantIds.push(u1.tenant.id, u2.tenant.id);

  // Add u2 as MEMBER, verify access, then remove u2 and verify immediate 403
  const addRes = await app.inject({
    method: 'POST',
    url: `/tenants/${u1.tenant.id}/members`,
    headers: { authorization: `Bearer ${u1.accessToken}` },
    payload: { email: u2.user.email, role: 'MEMBER' },
  });
  const mem2Id = addRes.json().membership.id;

  const okAccess = await app.inject({
    method: 'GET',
    url: `/tenants/${u1.tenant.id}`,
    headers: { authorization: `Bearer ${u2.accessToken}` },
  });
  assert.equal(okAccess.statusCode, 200);

  await app.inject({
    method: 'DELETE',
    url: `/tenants/${u1.tenant.id}/members/${mem2Id}`,
    headers: { authorization: `Bearer ${u1.accessToken}` },
  });

  const revokedAccess = await app.inject({
    method: 'GET',
    url: `/tenants/${u1.tenant.id}`,
    headers: { authorization: `Bearer ${u2.accessToken}` },
  });
  assert.equal(revokedAccess.statusCode, 403);

  // Promote u2 as second OWNER directly in DB, then concurrently try to remove both OWNERs
  const mem2Owner = await prisma.tenantMembership.create({
    data: { tenantId: u1.tenant.id, userId: u2.user.id, role: 'OWNER' },
  });
  const mem1 = await prisma.tenantMembership.findUnique({
    where: { tenantId_userId: { tenantId: u1.tenant.id, userId: u1.user.id } },
  });

  const [d1, d2] = await Promise.all([
    app.inject({
      method: 'DELETE',
      url: `/tenants/${u1.tenant.id}/members/${mem1.id}`,
      headers: { authorization: `Bearer ${u2.accessToken}` },
    }),
    app.inject({
      method: 'DELETE',
      url: `/tenants/${u1.tenant.id}/members/${mem2Owner.id}`,
      headers: { authorization: `Bearer ${u1.accessToken}` },
    }),
  ]);
  const statuses = [d1.statusCode, d2.statusCode].sort();
  assert.equal(statuses[0], 200);
  assert.ok(statuses[1] === 409 || statuses[1] === 403);
  const remainingOwners = await prisma.tenantMembership.count({
    where: { tenantId: u1.tenant.id, role: 'OWNER' },
  });
  assert.equal(remainingOwners, 1);
});
