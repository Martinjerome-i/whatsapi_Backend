import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  prisma,
  uid,
  createTestApp,
  cleanupUsersByIds,
} from '../../auth/helpers/auth-test-harness.mjs';

let app;
let ipCounter = 1;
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

async function registerUser(email, fullName) {
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    remoteAddress: `10.10.0.${++ipCounter}`,
    payload: { email, password: 'StrongPassword!123', fullName },
  });
  assert.equal(res.statusCode, 201);
  const body = res.json();
  createdUserIds.push(body.user.id);
  createdTenantIds.push(body.tenant.id);
  return body;
}

test('3E.4-1 Cross-tenant IDOR, header/body spoofing, and cross-tenant rate-limit isolation', async () => {
  const tag = uid('iso1');
  const ownerA = await registerUser(`ownA_${tag}@example.com`, 'Owner A');
  const ownerB = await registerUser(`ownB_${tag}@example.com`, 'Owner B');
  const memberA = await registerUser(`memA_${tag}@example.com`, 'Member A');

  // Add memberA to Tenant A as MEMBER
  const addMem = await app.inject({
    method: 'POST',
    url: `/tenants/${ownerA.tenant.id}/members`,
    headers: { authorization: `Bearer ${ownerA.accessToken}` },
    payload: { email: memberA.user.email, role: 'MEMBER' },
  });
  assert.equal(addMem.statusCode, 201);
  const memAId = addMem.json().membership.id;

  // Create an invitation in Tenant A
  const invRes = await app.inject({
    method: 'POST',
    url: `/tenants/${ownerA.tenant.id}/invitations`,
    headers: { authorization: `Bearer ${ownerA.accessToken}` },
    payload: { email: `pending_${tag}@example.com`, role: 'MEMBER' },
  });
  assert.equal(invRes.statusCode, 201);
  const invAId = invRes.json().invitation.id;

  // 1. Cross-tenant HTTP reads/writes by Owner B on Tenant A -> 403
  for (const [method, url, payload] of [
    ['GET', `/tenants/${ownerA.tenant.id}`, undefined],
    ['POST', `/tenants/${ownerA.tenant.id}/switch`, undefined],
    ['PATCH', `/tenants/${ownerA.tenant.id}`, { name: 'Hacked Name' }],
    ['GET', `/tenants/${ownerA.tenant.id}/members`, undefined],
    ['POST', `/tenants/${ownerA.tenant.id}/members`, { email: ownerB.user.email, role: 'ADMIN' }],
    ['PATCH', `/tenants/${ownerA.tenant.id}/members/${memAId}`, { role: 'ADMIN' }],
    ['DELETE', `/tenants/${ownerA.tenant.id}/members/${memAId}`, undefined],
    ['GET', `/tenants/${ownerA.tenant.id}/invitations`, undefined],
    ['POST', `/tenants/${ownerA.tenant.id}/invitations/${invAId}/revoke`, undefined],
  ]) {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${ownerB.accessToken}` },
      payload,
    });
    assert.equal(res.statusCode, 403, `Expected 403 for ${method} ${url}, got ${res.statusCode}`);
  }

  // 2. Cross-tenant UUID IDOR using Tenant B's route with Tenant A's membershipId/invitationId -> 404
  const crossMemPatch = await app.inject({
    method: 'PATCH',
    url: `/tenants/${ownerB.tenant.id}/members/${memAId}`,
    headers: { authorization: `Bearer ${ownerB.accessToken}` },
    payload: { role: 'ADMIN' },
  });
  assert.equal(crossMemPatch.statusCode, 404);

  const crossMemDel = await app.inject({
    method: 'DELETE',
    url: `/tenants/${ownerB.tenant.id}/members/${memAId}`,
    headers: { authorization: `Bearer ${ownerB.accessToken}` },
  });
  assert.equal(crossMemDel.statusCode, 404);

  const crossInvRevoke = await app.inject({
    method: 'POST',
    url: `/tenants/${ownerB.tenant.id}/invitations/${invAId}/revoke`,
    headers: { authorization: `Bearer ${ownerB.accessToken}` },
  });
  assert.equal(crossInvRevoke.statusCode, 404);

  // 3. X-Tenant-Id header spoofing & duplicate header rejection
  const healthCross = await app.inject({
    method: 'GET',
    url: '/email/health',
    headers: {
      authorization: `Bearer ${ownerB.accessToken}`,
      'x-tenant-id': ownerA.tenant.id,
    },
  });
  assert.equal(healthCross.statusCode, 403);

  const dupHeader = await app.inject({
    method: 'GET',
    url: `/tenants/${ownerA.tenant.id}`,
    headers: {
      authorization: `Bearer ${ownerA.accessToken}`,
      'x-tenant-id': [ownerA.tenant.id, ownerB.tenant.id],
    },
  });
  assert.equal(dupHeader.statusCode, 400);

  // 4. Body tenantId / role spoofing rejected by ValidationPipe (forbidNonWhitelisted)
  const bodySpoof = await app.inject({
    method: 'POST',
    url: '/tenants',
    headers: { authorization: `Bearer ${ownerB.accessToken}` },
    payload: { name: 'Valid Name', tenantId: ownerA.tenant.id, role: 'OWNER' },
  });
  assert.equal(bodySpoof.statusCode, 400);

  // 5. Cross-tenant rate-limit DoS prevention: Owner B spamming Tenant A's invitation endpoint
  //    must NOT exhaust Owner A's invitation quota in Tenant A.
  for (let i = 0; i < 12; i++) {
    const spam = await app.inject({
      method: 'POST',
      url: `/tenants/${ownerA.tenant.id}/invitations`,
      headers: { authorization: `Bearer ${ownerB.accessToken}` },
      payload: { email: `spam${i}_${tag}@example.com`, role: 'MEMBER' },
    });
    assert.ok([403, 429].includes(spam.statusCode));
  }
  const ownerAStillAllowed = await app.inject({
    method: 'POST',
    url: `/tenants/${ownerA.tenant.id}/invitations`,
    headers: { authorization: `Bearer ${ownerA.accessToken}` },
    payload: { email: `legit_${tag}@example.com`, role: 'MEMBER' },
  });
  assert.equal(ownerAStillAllowed.statusCode, 201);
});

test('3E.4-2 Role escalation matrix and concurrent last-OWNER protection', async () => {
  const tag = uid('iso2');
  const owner = await registerUser(`own_${tag}@example.com`, 'Owner');
  const admin = await registerUser(`adm_${tag}@example.com`, 'Admin');
  const member1 = await registerUser(`m1_${tag}@example.com`, 'Member 1');
  const member2 = await registerUser(`m2_${tag}@example.com`, 'Member 2');

  const addAdm = await app.inject({
    method: 'POST',
    url: `/tenants/${owner.tenant.id}/members`,
    headers: { authorization: `Bearer ${owner.accessToken}` },
    payload: { email: admin.user.email, role: 'ADMIN' },
  });
  assert.equal(addAdm.statusCode, 201);
  const admMemId = addAdm.json().membership.id;

  const addM1 = await app.inject({
    method: 'POST',
    url: `/tenants/${owner.tenant.id}/members`,
    headers: { authorization: `Bearer ${owner.accessToken}` },
    payload: { email: member1.user.email, role: 'MEMBER' },
  });
  assert.equal(addM1.statusCode, 201);
  const m1MemId = addM1.json().membership.id;

  const addM2 = await app.inject({
    method: 'POST',
    url: `/tenants/${owner.tenant.id}/members`,
    headers: { authorization: `Bearer ${owner.accessToken}` },
    payload: { email: member2.user.email, role: 'MEMBER' },
  });
  assert.equal(addM2.statusCode, 201);
  const m2MemId = addM2.json().membership.id;

  const ownerMem = await prisma.tenantMembership.findUnique({
    where: { tenantId_userId: { tenantId: owner.tenant.id, userId: owner.user.id } },
  });
  assert.ok(ownerMem);

  // MEMBER blocked from ADMIN/OWNER actions
  for (const [method, url, payload, headers] of [
    ['PATCH', `/tenants/${owner.tenant.id}`, { name: 'Nope' }, {}],
    ['POST', `/tenants/${owner.tenant.id}/members`, { email: member2.user.email, role: 'MEMBER' }, {}],
    ['PATCH', `/tenants/${owner.tenant.id}/members/${m2MemId}`, { role: 'ADMIN' }, {}],
    ['DELETE', `/tenants/${owner.tenant.id}/members/${m2MemId}`, undefined, {}],
    ['POST', `/tenants/${owner.tenant.id}/invitations`, { email: `x_${tag}@example.com`, role: 'MEMBER' }, {}],
    ['GET', `/tenants/${owner.tenant.id}/invitations`, undefined, {}],
    ['GET', '/email/health', undefined, { 'x-tenant-id': owner.tenant.id }],
  ]) {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${member1.accessToken}`, ...headers },
      payload,
    });
    assert.equal(res.statusCode, 403, `MEMBER should be 403 on ${method} ${url}`);
  }

  // ADMIN blocked from OWNER-only role updates and removing OWNER
  const admRolePatch = await app.inject({
    method: 'PATCH',
    url: `/tenants/${owner.tenant.id}/members/${m1MemId}`,
    headers: { authorization: `Bearer ${admin.accessToken}` },
    payload: { role: 'ADMIN' },
  });
  assert.equal(admRolePatch.statusCode, 403);

  const admDelOwner = await app.inject({
    method: 'DELETE',
    url: `/tenants/${owner.tenant.id}/members/${ownerMem.id}`,
    headers: { authorization: `Bearer ${admin.accessToken}` },
  });
  assert.equal(admDelOwner.statusCode, 403);

  // Cannot assign OWNER via addMember, createInvitation, or updateMemberRole
  const addOwner = await app.inject({
    method: 'POST',
    url: `/tenants/${owner.tenant.id}/members`,
    headers: { authorization: `Bearer ${owner.accessToken}` },
    payload: { email: `nobody_${tag}@example.com`, role: 'OWNER' },
  });
  assert.equal(addOwner.statusCode, 400);

  const patchOwner = await app.inject({
    method: 'PATCH',
    url: `/tenants/${owner.tenant.id}/members/${admMemId}`,
    headers: { authorization: `Bearer ${owner.accessToken}` },
    payload: { role: 'OWNER' },
  });
  assert.equal(patchOwner.statusCode, 400);

  // Concurrent last-OWNER demotion & removal must all fail with 409 and preserve OWNER
  const [c1, c2] = await Promise.all([
    app.inject({
      method: 'PATCH',
      url: `/tenants/${owner.tenant.id}/members/${ownerMem.id}`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: { role: 'ADMIN' },
    }),
    app.inject({
      method: 'DELETE',
      url: `/tenants/${owner.tenant.id}/members/${ownerMem.id}`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
    }),
  ]);
  assert.equal(c1.statusCode, 409);
  assert.equal(c2.statusCode, 409);

  const stillOwner = await prisma.tenantMembership.findUnique({
    where: { id: ownerMem.id },
  });
  assert.equal(stillOwner?.role, 'OWNER');
});

test('3E.4-3 Tenant lifecycle: suspended, deleted, revoked+re-added, and disabled user', async () => {
  const tag = uid('iso3');
  const owner = await registerUser(`own_${tag}@example.com`, 'Owner');
  const member = await registerUser(`mem_${tag}@example.com`, 'Member');

  const addMem = await app.inject({
    method: 'POST',
    url: `/tenants/${owner.tenant.id}/members`,
    headers: { authorization: `Bearer ${owner.accessToken}` },
    payload: { email: member.user.email, role: 'MEMBER' },
  });
  assert.equal(addMem.statusCode, 201);
  const memId = addMem.json().membership.id;

  // Member can read Tenant while active
  const ok1 = await app.inject({
    method: 'GET',
    url: `/tenants/${owner.tenant.id}`,
    headers: { authorization: `Bearer ${member.accessToken}` },
  });
  assert.equal(ok1.statusCode, 200);

  // Revoke membership -> stale JWT immediately loses access
  const del = await app.inject({
    method: 'DELETE',
    url: `/tenants/${owner.tenant.id}/members/${memId}`,
    headers: { authorization: `Bearer ${owner.accessToken}` },
  });
  assert.equal(del.statusCode, 200);

  const deniedAfterRevoke = await app.inject({
    method: 'GET',
    url: `/tenants/${owner.tenant.id}`,
    headers: { authorization: `Bearer ${member.accessToken}` },
  });
  assert.equal(deniedAfterRevoke.statusCode, 403);

  // Re-add member -> access restored
  const reAdd = await app.inject({
    method: 'POST',
    url: `/tenants/${owner.tenant.id}/members`,
    headers: { authorization: `Bearer ${owner.accessToken}` },
    payload: { email: member.user.email, role: 'MEMBER' },
  });
  assert.equal(reAdd.statusCode, 201);

  const okAfterReAdd = await app.inject({
    method: 'GET',
    url: `/tenants/${owner.tenant.id}`,
    headers: { authorization: `Bearer ${member.accessToken}` },
  });
  assert.equal(okAfterReAdd.statusCode, 200);

  // Suspend tenant -> Owner immediately gets 403 and tenant is hidden from GET /tenants
  await prisma.tenant.update({
    where: { id: owner.tenant.id },
    data: { status: 'SUSPENDED' },
  });

  const deniedSuspended = await app.inject({
    method: 'GET',
    url: `/tenants/${owner.tenant.id}`,
    headers: { authorization: `Bearer ${owner.accessToken}` },
  });
  assert.equal(deniedSuspended.statusCode, 403);

  const listSuspended = await app.inject({
    method: 'GET',
    url: '/tenants',
    headers: { authorization: `Bearer ${owner.accessToken}` },
  });
  assert.equal(listSuspended.statusCode, 200);
  assert.equal(listSuspended.json().tenants.length, 0);

  // Restore ACTIVE, then soft-delete tenant -> Owner gets 403
  await prisma.tenant.update({
    where: { id: owner.tenant.id },
    data: { status: 'ACTIVE', deletedAt: new Date() },
  });
  const deniedDeleted = await app.inject({
    method: 'GET',
    url: `/tenants/${owner.tenant.id}`,
    headers: { authorization: `Bearer ${owner.accessToken}` },
  });
  assert.equal(deniedDeleted.statusCode, 403);

  // Disable user -> existing JWT immediately gets 401
  await prisma.user.update({
    where: { id: member.user.id },
    data: { isActive: false },
  });
  const deniedDisabledUser = await app.inject({
    method: 'GET',
    url: '/users/me',
    headers: { authorization: `Bearer ${member.accessToken}` },
  });
  assert.equal(deniedDisabledUser.statusCode, 401);
});

test('3E.4-4 PostgreSQL composite FK enforcement & nested relation isolation', async () => {
  const tag = uid('iso4');
  const tenantA = await prisma.tenant.create({
    data: { name: `TA_${tag}`, slug: `ta-${tag}` },
  });
  const tenantB = await prisma.tenant.create({
    data: { name: `TB_${tag}`, slug: `tb-${tag}` },
  });
  createdTenantIds.push(tenantA.id, tenantB.id);

  const instB = await prisma.whatsappInstance.create({
    data: {
      tenantId: tenantB.id,
      instanceCode: `${Date.now()}`.slice(-10),
      name: 'Instance B',
    },
  });

  // Cross-tenant ApiToken -> WhatsappInstance(B) must fail at DB level
  await assert.rejects(
    prisma.apiToken.create({
      data: {
        tenantId: tenantA.id,
        instanceId: instB.id,
        name: 'Cross Token',
        tokenPrefix: 'wa_live_',
        tokenHash: randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, ''),
        scopes: ['messages:send'],
      },
    }),
    (err) => err.code === 'P2003',
  );

  // Cross-tenant Webhook -> WhatsappInstance(B) must fail at DB level
  await assert.rejects(
    prisma.webhook.create({
      data: {
        tenantId: tenantA.id,
        instanceId: instB.id,
        name: 'Cross Webhook',
        url: 'https://example.com/hook',
        secretEncrypted: 'enc',
        events: ['MESSAGE_RECEIVED'],
      },
    }),
    (err) => err.code === 'P2003',
  );

  // Nested relation query on Tenant A must never include Tenant B's instances
  const nestedA = await prisma.tenant.findUnique({
    where: { id: tenantA.id },
    include: { instances: true },
  });
  assert.equal(nestedA?.instances.length, 0);
});
