import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  prisma,
  uid,
  createTestApp,
  cleanupUsersByIds,
} from '../auth/helpers/auth-test-harness.mjs';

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

test('2.1 Workspace creation, switching, and full invitation lifecycle', async () => {
  const tag = uid('ws');
  const slugSafe = tag.replace(/_/g, '-');

  const regA = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `owner_${tag}@example.com`, password: 'StrongPassword!123', fullName: 'WS Owner' },
  });
  const regB = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `exist_${tag}@example.com`, password: 'StrongPassword!123', fullName: 'Existing User' },
  });
  const regWrong = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `wrong_${tag}@example.com`, password: 'StrongPassword!123', fullName: 'Wrong User' },
  });

  const owner = regA.json();
  const existing = regB.json();
  const wrongUser = regWrong.json();
  createdUserIds.push(owner.user.id, existing.user.id, wrongUser.user.id);
  createdTenantIds.push(owner.tenant.id, existing.tenant.id, wrongUser.tenant.id);

  // 1. Unauthorized creation -> 401
  const unauthCreate = await app.inject({
    method: 'POST',
    url: '/tenants',
    payload: { name: 'Unauth WS' },
  });
  assert.equal(unauthCreate.statusCode, 401);

  // 2. Create additional workspace -> 201 + OWNER
  const wsRes = await app.inject({
    method: 'POST',
    url: '/tenants',
    headers: { authorization: `Bearer ${owner.accessToken}` },
    payload: { name: 'Second Workspace', slug: `ws-${slugSafe}` },
  });
  assert.equal(wsRes.statusCode, 201);
  const ws2 = wsRes.json().tenant;
  createdTenantIds.push(ws2.id);
  assert.equal(ws2.role, 'OWNER');

  // Duplicate slug -> 409
  const wsDup = await app.inject({
    method: 'POST',
    url: '/tenants',
    headers: { authorization: `Bearer ${owner.accessToken}` },
    payload: { name: 'Dup WS', slug: `ws-${slugSafe}` },
  });
  assert.equal(wsDup.statusCode, 409);

  // 3. Tenant switching -> 200 for member, 403 for non-member
  const switchOk = await app.inject({
    method: 'POST',
    url: `/tenants/${ws2.id}/switch`,
    headers: { authorization: `Bearer ${owner.accessToken}` },
  });
  assert.equal(switchOk.statusCode, 200);
  assert.equal(switchOk.json().activeTenant.id, ws2.id);

  const switchDenied = await app.inject({
    method: 'POST',
    url: `/tenants/${ws2.id}/switch`,
    headers: { authorization: `Bearer ${wrongUser.accessToken}` },
  });
  assert.equal(switchDenied.statusCode, 403);

  // 4. Create invitation for existing user
  const invRes = await app.inject({
    method: 'POST',
    url: `/tenants/${ws2.id}/invitations`,
    headers: { authorization: `Bearer ${owner.accessToken}` },
    payload: { email: existing.user.email, role: 'ADMIN' },
  });
  assert.equal(invRes.statusCode, 201);
  const invId = invRes.json().invitation.id;
  assert.equal(invRes.json().invitation.tokenHash, undefined);

  // Duplicate pending invitation -> 409
  const invDup = await app.inject({
    method: 'POST',
    url: `/tenants/${ws2.id}/invitations`,
    headers: { authorization: `Bearer ${owner.accessToken}` },
    payload: { email: existing.user.email, role: 'MEMBER' },
  });
  assert.equal(invDup.statusCode, 409);

  // List invitations
  const invList = await app.inject({
    method: 'GET',
    url: `/tenants/${ws2.id}/invitations`,
    headers: { authorization: `Bearer ${owner.accessToken}` },
  });
  assert.equal(invList.statusCode, 200);
  assert.equal(invList.json().invitations.length, 1);

  // Revoke invitation
  const revRes = await app.inject({
    method: 'POST',
    url: `/tenants/${ws2.id}/invitations/${invId}/revoke`,
    headers: { authorization: `Bearer ${owner.accessToken}` },
  });
  assert.equal(revRes.statusCode, 200);
  assert.equal(revRes.json().invitation.status, 'REVOKED');

  // Direct DB invitation token for deterministic accept tests (existing user)
  const rawTok1 = randomBytes(32).toString('base64url');
  await prisma.tenantInvitation.create({
    data: {
      tenantId: ws2.id,
      invitedByUserId: owner.user.id,
      email: existing.user.email,
      role: 'ADMIN',
      tokenHash: createHash('sha256').update(rawTok1).digest('hex'),
      expiresAt: new Date(Date.now() + 3600_000),
    },
  });

  // Wrong email user cannot accept -> 403
  const wrongAccept = await app.inject({
    method: 'POST',
    url: '/invitations/accept',
    headers: { authorization: `Bearer ${wrongUser.accessToken}` },
    payload: { token: rawTok1 },
  });
  assert.equal(wrongAccept.statusCode, 403);

  // Existing user accepts -> 200
  const okAccept = await app.inject({
    method: 'POST',
    url: '/invitations/accept',
    headers: { authorization: `Bearer ${existing.accessToken}` },
    payload: { token: rawTok1 },
  });
  assert.equal(okAccept.statusCode, 200);
  assert.equal(okAccept.json().tenant.role, 'ADMIN');

  // Reused invitation -> 409
  const reuseAccept = await app.inject({
    method: 'POST',
    url: '/invitations/accept',
    headers: { authorization: `Bearer ${existing.accessToken}` },
    payload: { token: rawTok1 },
  });
  assert.equal(reuseAccept.statusCode, 409);

  // New unregistered email invited -> registers -> accepts
  const newEmail = `newinvitee_${tag}@example.com`;
  const rawTok2 = randomBytes(32).toString('base64url');
  await prisma.tenantInvitation.create({
    data: {
      tenantId: ws2.id,
      invitedByUserId: owner.user.id,
      email: newEmail,
      role: 'MEMBER',
      tokenHash: createHash('sha256').update(rawTok2).digest('hex'),
      expiresAt: new Date(Date.now() + 3600_000),
    },
  });

  const regNew = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: newEmail, password: 'StrongPassword!123', fullName: 'New Invitee' },
  });
  const newUser = regNew.json();
  createdUserIds.push(newUser.user.id);
  createdTenantIds.push(newUser.tenant.id);

  const newAccept = await app.inject({
    method: 'POST',
    url: '/invitations/accept',
    headers: { authorization: `Bearer ${newUser.accessToken}` },
    payload: { token: rawTok2 },
  });
  assert.equal(newAccept.statusCode, 200);
  assert.equal(newAccept.json().tenant.role, 'MEMBER');

  // MEMBER cannot invite -> 403
  const memInvite = await app.inject({
    method: 'POST',
    url: `/tenants/${ws2.id}/invitations`,
    headers: { authorization: `Bearer ${newUser.accessToken}` },
    payload: { email: `other_${tag}@example.com`, role: 'MEMBER' },
  });
  assert.equal(memInvite.statusCode, 403);

  // Expired invitation -> 400
  const rawTokExp = randomBytes(32).toString('base64url');
  await prisma.tenantInvitation.create({
    data: {
      tenantId: ws2.id,
      invitedByUserId: owner.user.id,
      email: wrongUser.user.email,
      role: 'MEMBER',
      tokenHash: createHash('sha256').update(rawTokExp).digest('hex'),
      expiresAt: new Date(Date.now() - 1000),
    },
  });
  const expAccept = await app.inject({
    method: 'POST',
    url: '/invitations/accept',
    headers: { authorization: `Bearer ${wrongUser.accessToken}` },
    payload: { token: rawTokExp },
  });
  assert.equal(expAccept.statusCode, 400);
});
