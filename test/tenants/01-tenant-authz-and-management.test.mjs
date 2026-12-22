import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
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

test('7.1 TenantGuard, RolesGuard, member management, last-OWNER protection, and cross-tenant isolation', async () => {
  const tag = uid('ten');

  // Register Owner A (Tenant A), User B (Tenant B), User C (Member candidate)
  const regA = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `ownA_${tag}@example.com`, password: 'StrongPassword!123', fullName: 'Owner A' },
  });
  const regB = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `ownB_${tag}@example.com`, password: 'StrongPassword!123', fullName: 'Owner B' },
  });
  const regC = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `memC_${tag}@example.com`, password: 'StrongPassword!123', fullName: 'Member C' },
  });

  const ownerA = regA.json();
  const ownerB = regB.json();
  const userC = regC.json();
  createdUserIds.push(ownerA.user.id, ownerB.user.id, userC.user.id);
  createdTenantIds.push(ownerA.tenant.id, ownerB.tenant.id);

  // 1. GET /tenants
  const listA = await app.inject({
    method: 'GET',
    url: '/tenants',
    headers: { authorization: `Bearer ${ownerA.accessToken}` },
  });
  assert.equal(listA.statusCode, 200);
  assert.equal(listA.json().tenants.length, 1);
  assert.equal(listA.json().tenants[0].id, ownerA.tenant.id);

  // 2. Cross-tenant access rejected (Owner B -> Tenant A)
  const crossGet = await app.inject({
    method: 'GET',
    url: `/tenants/${ownerA.tenant.id}`,
    headers: { authorization: `Bearer ${ownerB.accessToken}` },
  });
  assert.equal(crossGet.statusCode, 403);

  // 3. Header/route mismatch rejected with 400
  const mismatch = await app.inject({
    method: 'GET',
    url: `/tenants/${ownerA.tenant.id}`,
    headers: {
      authorization: `Bearer ${ownerA.accessToken}`,
      'x-tenant-id': ownerB.tenant.id,
    },
  });
  assert.equal(mismatch.statusCode, 400);

  // 4. PATCH /tenants/:tenantId (OWNER allowed, duplicate slug 409)
  const slugSafe = tag.replace(/_/g, '-');
  const patchOk = await app.inject({
    method: 'PATCH',
    url: `/tenants/${ownerA.tenant.id}`,
    headers: { authorization: `Bearer ${ownerA.accessToken}` },
    payload: { name: 'Updated Tenant A', slug: `updated-${slugSafe}` },
  });
  assert.equal(patchOk.statusCode, 200);
  assert.equal(patchOk.json().tenant.slug, `updated-${slugSafe}`);

  const patchDup = await app.inject({
    method: 'PATCH',
    url: `/tenants/${ownerB.tenant.id}`,
    headers: { authorization: `Bearer ${ownerB.accessToken}` },
    payload: { slug: `updated-${slugSafe}` },
  });
  assert.equal(patchDup.statusCode, 409);

  // 5. Add User C as MEMBER, User B as ADMIN
  const addC = await app.inject({
    method: 'POST',
    url: `/tenants/${ownerA.tenant.id}/members`,
    headers: { authorization: `Bearer ${ownerA.accessToken}` },
    payload: { email: userC.user.email, role: 'MEMBER' },
  });
  assert.equal(addC.statusCode, 201);
  const memCId = addC.json().membership.id;

  const addB = await app.inject({
    method: 'POST',
    url: `/tenants/${ownerA.tenant.id}/members`,
    headers: { authorization: `Bearer ${ownerA.accessToken}` },
    payload: { email: ownerB.user.email, role: 'ADMIN' },
  });
  assert.equal(addB.statusCode, 201);
  const memBId = addB.json().membership.id;

  // Duplicate membership -> 409
  const addDup = await app.inject({
    method: 'POST',
    url: `/tenants/${ownerA.tenant.id}/members`,
    headers: { authorization: `Bearer ${ownerA.accessToken}` },
    payload: { email: userC.user.email, role: 'MEMBER' },
  });
  assert.equal(addDup.statusCode, 409);

  // Unknown email -> 404
  const addMissing = await app.inject({
    method: 'POST',
    url: `/tenants/${ownerA.tenant.id}/members`,
    headers: { authorization: `Bearer ${ownerA.accessToken}` },
    payload: { email: `missing_${tag}@example.com`, role: 'MEMBER' },
  });
  assert.equal(addMissing.statusCode, 404);

  // 6. MEMBER cannot update tenant or add members (403), but CAN list members (200)
  const memPatch = await app.inject({
    method: 'PATCH',
    url: `/tenants/${ownerA.tenant.id}`,
    headers: { authorization: `Bearer ${userC.accessToken}` },
    payload: { name: 'Hacked' },
  });
  assert.equal(memPatch.statusCode, 403);

  const memList = await app.inject({
    method: 'GET',
    url: `/tenants/${ownerA.tenant.id}/members`,
    headers: { authorization: `Bearer ${userC.accessToken}` },
  });
  assert.equal(memList.statusCode, 200);
  assert.equal(memList.json().members.length, 3);
  assert.equal(memList.json().members[0].user.passwordHash, undefined);

  // 7. Role change: ADMIN cannot change roles (403); OWNER can change MEMBER -> ADMIN (200); cannot assign OWNER (400)
  const adminRoleChange = await app.inject({
    method: 'PATCH',
    url: `/tenants/${ownerA.tenant.id}/members/${memCId}`,
    headers: { authorization: `Bearer ${ownerB.accessToken}` },
    payload: { role: 'ADMIN' },
  });
  assert.equal(adminRoleChange.statusCode, 403);

  const ownerAssignOwner = await app.inject({
    method: 'PATCH',
    url: `/tenants/${ownerA.tenant.id}/members/${memCId}`,
    headers: { authorization: `Bearer ${ownerA.accessToken}` },
    payload: { role: 'OWNER' },
  });
  assert.equal(ownerAssignOwner.statusCode, 400);

  const ownerPromote = await app.inject({
    method: 'PATCH',
    url: `/tenants/${ownerA.tenant.id}/members/${memCId}`,
    headers: { authorization: `Bearer ${ownerA.accessToken}` },
    payload: { role: 'ADMIN' },
  });
  assert.equal(ownerPromote.statusCode, 200);
  assert.equal(ownerPromote.json().membership.role, 'ADMIN');

  // 8. Last OWNER protection: Owner A cannot demote or remove themselves
  const ownerMembership = memList.json().members.find((m) => m.userId === ownerA.user.id);
  const demoteLastOwner = await app.inject({
    method: 'PATCH',
    url: `/tenants/${ownerA.tenant.id}/members/${ownerMembership.id}`,
    headers: { authorization: `Bearer ${ownerA.accessToken}` },
    payload: { role: 'ADMIN' },
  });
  assert.equal(demoteLastOwner.statusCode, 409);

  const removeLastOwner = await app.inject({
    method: 'DELETE',
    url: `/tenants/${ownerA.tenant.id}/members/${ownerMembership.id}`,
    headers: { authorization: `Bearer ${ownerA.accessToken}` },
  });
  assert.equal(removeLastOwner.statusCode, 409);

  // 9. ADMIN cannot remove another ADMIN (403); OWNER can remove ADMIN (200)
  const adminRemoveAdmin = await app.inject({
    method: 'DELETE',
    url: `/tenants/${ownerA.tenant.id}/members/${memCId}`,
    headers: { authorization: `Bearer ${ownerB.accessToken}` },
  });
  assert.equal(adminRemoveAdmin.statusCode, 403);

  const ownerRemoveC = await app.inject({
    method: 'DELETE',
    url: `/tenants/${ownerA.tenant.id}/members/${memCId}`,
    headers: { authorization: `Bearer ${ownerA.accessToken}` },
  });
  assert.equal(ownerRemoveC.statusCode, 200);

  // User B self-leaves Tenant A (200)
  const selfLeaveB = await app.inject({
    method: 'DELETE',
    url: `/tenants/${ownerA.tenant.id}/members/${memBId}`,
    headers: { authorization: `Bearer ${ownerB.accessToken}` },
  });
  assert.equal(selfLeaveB.statusCode, 200);

  // 10. Inactive tenant rejection (403)
  await prisma.tenant.update({
    where: { id: ownerA.tenant.id },
    data: { status: 'SUSPENDED' },
  });
  const suspendedRes = await app.inject({
    method: 'GET',
    url: `/tenants/${ownerA.tenant.id}`,
    headers: { authorization: `Bearer ${ownerA.accessToken}` },
  });
  assert.equal(suspendedRes.statusCode, 403);
});
