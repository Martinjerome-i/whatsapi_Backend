import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { prisma, uid, randomSha256Hex, TestTracker } from './helpers/db-test-harness.mjs';

after(async () => {
  await prisma.$disconnect();
});

test('7.1 Nullable composite FK allows tenant-wide ApiToken and Webhook with instanceId = null', async () => {
  const tracker = new TestTracker();
  try {
    const tag = uid('nullfk');
    const tenant = await prisma.tenant.create({ data: { name: 'NullFK', slug: `nullfk-${tag}` } });
    tracker.tenantIds.push(tenant.id);

    const token = await prisma.apiToken.create({
      data: {
        tenantId: tenant.id,
        instanceId: null,
        name: 'Tenant-Wide Token',
        tokenPrefix: 'wa_live_tw',
        tokenHash: randomSha256Hex(),
        scopes: ['instances:write'],
      },
    });
    tracker.apiTokenIds.push(token.id);
    assert.equal(token.instanceId, null);

    const webhook = await prisma.webhook.create({
      data: {
        tenantId: tenant.id,
        instanceId: null,
        name: 'Tenant-Wide Webhook',
        url: 'https://example.test/tenant-wide',
        secretEncrypted: 'v1:iv:tag:tw',
        events: ['INSTANCE_STATE_CHANGED'],
      },
    });
    tracker.webhookIds.push(webhook.id);
    assert.equal(webhook.instanceId, null);
  } finally {
    await tracker.cleanup();
  }
});
