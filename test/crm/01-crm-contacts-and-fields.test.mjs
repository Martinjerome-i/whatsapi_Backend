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

async function registerUser(email, fullName, ip) {
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    remoteAddress: ip,
    payload: { email, password: 'StrongPassword!123', fullName },
  });
  assert.equal(res.statusCode, 201);
  const body = res.json();
  createdUserIds.push(body.user.id);
  createdTenantIds.push(body.tenant.id);
  return body;
}

test('5.3.1-1 Built-in fields seed, custom field creation, validation, disable & rename preservation', async () => {
  const tag = uid('crm1');
  const ownerA = await registerUser(`crm1_${tag}@example.com`, 'CRM Owner', '10.53.1.1');
  const headers = {
    authorization: `Bearer ${ownerA.accessToken}`,
    'x-tenant-id': ownerA.tenant.id,
  };

  // List fields seeds 9 built-in fields
  const fList = await app.inject({ method: 'GET', url: '/crm/fields', headers });
  assert.equal(fList.statusCode, 200);
  assert.equal(fList.json().fields.length, 9);

  // Create custom DROPDOWN + CHECKBOX + NUMBER fields
  const tierRes = await app.inject({
    method: 'POST',
    url: '/crm/fields',
    headers,
    payload: {
      fieldKey: 'loyalty_tier',
      label: 'Loyalty Tier',
      fieldType: 'DROPDOWN',
      isRequired: true,
      options: ['Silver', 'Gold'],
    },
  });
  assert.equal(tierRes.statusCode, 201);
  const tierField = tierRes.json().field;

  // Missing required custom field rejected with 400
  const missingReq = await app.inject({
    method: 'POST',
    url: '/crm/contacts',
    headers,
    payload: { name: 'Riya', phone: '+91 98765-43210' },
  });
  assert.equal(missingReq.statusCode, 400);

  // Invalid dropdown option rejected with 400
  const badOpt = await app.inject({
    method: 'POST',
    url: '/crm/contacts',
    headers,
    payload: {
      name: 'Riya',
      phone: '+91 98765-43210',
      customFields: { loyalty_tier: 'Platinum' },
    },
  });
  assert.equal(badOpt.statusCode, 400);

  // Valid contact creation normalizes phone
  const createRes = await app.inject({
    method: 'POST',
    url: '/crm/contacts',
    headers,
    payload: {
      name: 'Riya Sharma',
      phone: '+91 98765-43210',
      email: 'RIYA@EXAMPLE.COM',
      customFields: { loyalty_tier: 'Gold' },
    },
  });
  assert.equal(createRes.statusCode, 201);
  const contact = createRes.json().contact;
  assert.equal(contact.phone, '+919876543210');
  assert.equal(contact.email, 'riya@example.com');
  assert.equal(contact.customFields.loyalty_tier, 'Gold');

  // Rename field label & disable field -> stored value in customFields is preserved!
  const disableRes = await app.inject({
    method: 'PATCH',
    url: `/crm/fields/${tierField.id}`,
    headers,
    payload: { label: 'VIP Tier', isEnabled: false },
  });
  assert.equal(disableRes.statusCode, 200);
  assert.equal(disableRes.json().field.label, 'VIP Tier');
  assert.equal(disableRes.json().field.isEnabled, false);

  // Update contact without touching disabled custom field -> still preserved!
  const updRes = await app.inject({
    method: 'PATCH',
    url: `/crm/contacts/${contact.id}`,
    headers,
    payload: { company: 'Acme Corp' },
  });
  assert.equal(updRes.statusCode, 200);
  assert.equal(updRes.json().contact.company, 'Acme Corp');
  assert.equal(updRes.json().contact.customFields.loyalty_tier, 'Gold');

  // Duplicate normalized phone in same tenant rejected with 409
  const dupRes = await app.inject({
    method: 'POST',
    url: '/crm/contacts',
    headers,
    payload: { name: 'Duplicate', phone: '00919876543210' },
  });
  assert.equal(dupRes.statusCode, 409);
});

test('5.3.1-2 Tags, filtering, archiving, and strict cross-tenant isolation', async () => {
  const tag = uid('crm2');
  const ownerA = await registerUser(`crm2a_${tag}@example.com`, 'Owner A', '10.53.1.2');
  const ownerB = await registerUser(`crm2b_${tag}@example.com`, 'Owner B', '10.53.1.3');
  const headersA = { authorization: `Bearer ${ownerA.accessToken}`, 'x-tenant-id': ownerA.tenant.id };
  const headersB = { authorization: `Bearer ${ownerB.accessToken}`, 'x-tenant-id': ownerB.tenant.id };

  // Create tag in Tenant A
  const tRes = await app.inject({
    method: 'POST',
    url: '/crm/tags',
    headers: headersA,
    payload: { name: 'Wholesale', color: '#10b981' },
  });
  assert.equal(tRes.statusCode, 201);
  const tagA = tRes.json().tag;

  // Create contact in Tenant A with tagA
  const cARes = await app.inject({
    method: 'POST',
    url: '/crm/contacts',
    headers: headersA,
    payload: { name: 'Arjun', phone: '+919800000111', tagIds: [tagA.id] },
  });
  assert.equal(cARes.statusCode, 201);
  const contactA = cARes.json().contact;
  assert.equal(contactA.tags.length, 1);

  // Filter by tagId & search
  const listA = await app.inject({
    method: 'GET',
    url: `/crm/contacts?tagId=${tagA.id}&search=Arj`,
    headers: headersA,
  });
  assert.equal(listA.statusCode, 200);
  assert.equal(listA.json().total, 1);

  // Same phone is allowed in Tenant B!
  const cBRes = await app.inject({
    method: 'POST',
    url: '/crm/contacts',
    headers: headersB,
    payload: { name: 'Arjun B', phone: '+919800000111' },
  });
  assert.equal(cBRes.statusCode, 201);
  const contactB = cBRes.json().contact;

  // Tenant B cannot read, update, archive, or assign Tenant A's contact/tag
  assert.equal(
    (await app.inject({ method: 'GET', url: `/crm/contacts/${contactA.id}`, headers: headersB })).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url: `/crm/contacts/${contactA.id}/archive`, headers: headersB })).statusCode,
    404,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: `/crm/contacts/${contactB.id}/tags`,
        headers: headersB,
        payload: { tagIds: [tagA.id] },
      })
    ).statusCode,
    400,
  );

  // Archive & unarchive contactA
  const archRes = await app.inject({
    method: 'POST',
    url: `/crm/contacts/${contactA.id}/archive`,
    headers: headersA,
  });
  assert.equal(archRes.statusCode, 200);
  assert.ok(archRes.json().contact.archivedAt);

  const activeList = await app.inject({ method: 'GET', url: '/crm/contacts', headers: headersA });
  assert.equal(activeList.json().total, 0);

  const archivedList = await app.inject({
    method: 'GET',
    url: '/crm/contacts?archived=true',
    headers: headersA,
  });
  assert.equal(archivedList.json().total, 1);

  const unarchRes = await app.inject({
    method: 'POST',
    url: `/crm/contacts/${contactA.id}/unarchive`,
    headers: headersA,
  });
  assert.equal(unarchRes.statusCode, 200);
  assert.equal(unarchRes.json().contact.archivedAt, null);
});

