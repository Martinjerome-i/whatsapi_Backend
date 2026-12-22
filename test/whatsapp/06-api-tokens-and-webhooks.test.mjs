import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import { WAMessageStatus } from '@whiskeysockets/baileys';
import { validateWebhookUrl } from '../../dist/modules/webhooks/ssrf-validator.js';
import { WebhookProcessor } from '../../dist/modules/webhooks/webhook.processor.js';
import { WebhookService } from '../../dist/modules/webhooks/webhook.service.js';
import { WhatsAppEventHandler } from '../../dist/modules/whatsapp/whatsapp-event.handler.js';
import {
  prisma,
  uid,
  createTestApp,
  cleanupUsersByIds,
} from '../auth/helpers/auth-test-harness.mjs';

let app;
let prevEncKey;
const createdUserIds = [];
const createdTenantIds = [];

before(async () => {
  prevEncKey = process.env.SESSION_ENCRYPTION_KEY;
  process.env.SESSION_ENCRYPTION_KEY =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  app = await createTestApp();
});

after(async () => {
  if (prevEncKey === undefined) delete process.env.SESSION_ENCRYPTION_KEY;
  else process.env.SESSION_ENCRYPTION_KEY = prevEncKey;
  await cleanupUsersByIds(createdUserIds, createdTenantIds);
  await app?.close();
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

async function createInstance(tenantId, token) {
  const res = await app.inject({
    method: 'POST',
    url: '/instances',
    headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    payload: { name: `GW_${uid('i')}` },
  });
  assert.equal(res.statusCode, 201);
  const inst = res.json().instance;
  await prisma.whatsappInstance.update({ where: { id: inst.id }, data: { status: 'AUTHORIZED' } });
  return inst;
}

test('4.7-1 API Token creation, hash-only storage, gateway auth, instance scope, revocation, and JWT isolation', async () => {
  const tag = uid('tok');
  const ownerA = await registerUser(`ownA_${tag}@example.com`, 'Owner A', '10.47.0.1');
  const ownerB = await registerUser(`ownB_${tag}@example.com`, 'Owner B', '10.47.0.2');
  const instA1 = await createInstance(ownerA.tenant.id, ownerA.accessToken);
  const instA2 = await createInstance(ownerA.tenant.id, ownerA.accessToken);

  // Create instance-scoped API token for instA1
  const createTok = await app.inject({
    method: 'POST',
    url: '/api-tokens',
    headers: { authorization: `Bearer ${ownerA.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
    payload: {
      name: 'ERP Integration',
      instanceId: instA1.id,
      scopes: ['messages:send', 'messages:read', 'instances:read'],
      expiresInDays: 30,
    },
  });
  assert.equal(createTok.statusCode, 201);
  const rawToken = createTok.json().token;
  const tokenId = createTok.json().apiToken.id;
  assert.ok(rawToken.startsWith('wa_live_'));
  assert.equal(createTok.json().apiToken.tokenHash, undefined);

  // DB stores SHA-256 hash only, never plaintext
  const dbTok = await prisma.apiToken.findUnique({ where: { id: tokenId } });
  assert.ok(dbTok?.tokenHash && dbTok.tokenHash.length === 64);
  assert.notEqual(dbTok.tokenHash, rawToken);

  // List tokens never returns raw token or tokenHash
  const listTok = await app.inject({
    method: 'GET',
    url: '/api-tokens',
    headers: { authorization: `Bearer ${ownerA.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
  });
  assert.equal(listTok.statusCode, 200);
  assert.equal(JSON.stringify(listTok.json()).includes(rawToken), false);
  assert.equal(JSON.stringify(listTok.json()).includes(dbTok.tokenHash), false);

  // Gateway route accepts wa_live_ token for instA1
  const gwState = await app.inject({
    method: 'GET',
    url: `/v1/instances/${instA1.id}/state`,
    headers: { authorization: `Bearer ${rawToken}` },
  });
  assert.equal(gwState.statusCode, 200);
  assert.equal(gwState.json().instance.id, instA1.id);

  const gwSend = await app.inject({
    method: 'POST',
    url: `/v1/instances/${instA1.id}/messages`,
    headers: { authorization: `Bearer ${rawToken}` },
    payload: { to: '+919876543210', body: 'Gateway message' },
  });
  assert.equal(gwSend.statusCode, 202);

  // Instance scope enforcement: instA1 token rejected on instA2
  const wrongInst = await app.inject({
    method: 'GET',
    url: `/v1/instances/${instA2.id}/state`,
    headers: { authorization: `Bearer ${rawToken}` },
  });
  assert.equal(wrongInst.statusCode, 401);

  // JWT vs API-token isolation
  const jwtOnGw = await app.inject({
    method: 'GET',
    url: `/v1/instances/${instA1.id}/state`,
    headers: { authorization: `Bearer ${ownerA.accessToken}` },
  });
  assert.equal(jwtOnGw.statusCode, 401);

  const apiTokOnJwt = await app.inject({
    method: 'GET',
    url: '/users/me',
    headers: { authorization: `Bearer ${rawToken}` },
  });
  assert.equal(apiTokOnJwt.statusCode, 401);

  // Cross-tenant revocation blocked; Owner A revocation immediately blocks gateway
  const crossRevoke = await app.inject({
    method: 'POST',
    url: `/api-tokens/${tokenId}/revoke`,
    headers: { authorization: `Bearer ${ownerB.accessToken}`, 'x-tenant-id': ownerB.tenant.id },
  });
  assert.equal(crossRevoke.statusCode, 404);

  const revokeRes = await app.inject({
    method: 'POST',
    url: `/api-tokens/${tokenId}/revoke`,
    headers: { authorization: `Bearer ${ownerA.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
  });
  assert.equal(revokeRes.statusCode, 200);

  const afterRevoke = await app.inject({
    method: 'GET',
    url: `/v1/instances/${instA1.id}/state`,
    headers: { authorization: `Bearer ${rawToken}` },
  });
  assert.equal(afterRevoke.statusCode, 401);
});

test('4.7-2 SSRF validator blocks private IPs, metadata, DNS rebinding, and HTTP in production', async () => {
  await assert.rejects(() => validateWebhookUrl('http://127.0.0.1:8080/hook'));
  await assert.rejects(() => validateWebhookUrl('http://169.254.169.254/latest/meta-data/'));
  await assert.rejects(() => validateWebhookUrl('http://10.0.0.5/internal'));
  await assert.rejects(() => validateWebhookUrl('http://[::1]/hook'));
  await assert.rejects(() => validateWebhookUrl('https://user:pass@example.com/hook'));
  await assert.rejects(() => validateWebhookUrl('http://example.com/hook', { requireHttps: true }));

  // DNS rebinding to private IP blocked
  await assert.rejects(
    () =>
      validateWebhookUrl('https://rebind.example.com/hook', {
        dnsLookup: async () => [{ address: '192.168.1.10', family: 4 }],
      }),
    /private or reserved/,
  );

  // Public IP resolution allowed
  const ok = await validateWebhookUrl('https://hooks.example.com/wa', {
    requireHttps: true,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(ok.hostname, 'hooks.example.com');
});

test('4.7-3 Webhook CRUD, HMAC signing, real HTTP delivery, retries, dead-letter, replay, and event dispatch', async () => {
  const tag = uid('wh');
  const ownerA = await registerUser(`whA_${tag}@example.com`, 'WH Owner A', '10.47.0.3');
  const ownerB = await registerUser(`whB_${tag}@example.com`, 'WH Owner B', '10.47.0.4');
  const instA = await createInstance(ownerA.tenant.id, ownerA.accessToken);

  const receivedRequests = [];
  let nextStatus = 200;
  let nextLocation = null;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      receivedRequests.push({
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      if (nextLocation) {
        res.writeHead(302, { Location: nextLocation });
        res.end();
        nextLocation = null;
        return;
      }
      res.writeHead(nextStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: nextStatus < 400 }));
    });
  });

  const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  const whSvc = app.get(WebhookService);
  whSvc.setAllowLocalhostForTests(true);
  whSvc.setEncryptionKeyForTests('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');

  try {
    // Create webhook
    const createWh = await app.inject({
      method: 'POST',
      url: '/webhooks',
      headers: { authorization: `Bearer ${ownerA.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
      payload: {
        name: 'Primary Hook',
        url: `http://127.0.0.1:${port}/webhook`,
        instanceId: instA.id,
        events: ['MESSAGE_RECEIVED', 'MESSAGE_DELIVERED'],
      },
    });
    assert.equal(createWh.statusCode, 201, `Expected 201, got ${createWh.statusCode}: ${createWh.body}`);
    const wh = createWh.json().webhook;
    const secret1 = createWh.json().signingSecret;
    assert.ok(secret1.startsWith('whsec_'));

    // Rotate secret
    const rotRes = await app.inject({
      method: 'POST',
      url: `/webhooks/${wh.id}/rotate-secret`,
      headers: { authorization: `Bearer ${ownerA.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
    });
    assert.equal(rotRes.statusCode, 200);
    const secret2 = rotRes.json().signingSecret;
    assert.notEqual(secret2, secret1);

    // Trigger inbound message -> WebhookDelivery created (and duplicate event skipped)
    const prevWorker = process.env.IS_WORKER_RUNTIME;
    process.env.IS_WORKER_RUNTIME = 'true';
    try {
      const handler = new WhatsAppEventHandler(prisma, undefined, undefined, whSvc);
      const upsert = {
        messages: [
          {
            key: { remoteJid: '919876543210@s.whatsapp.net', fromMe: false, id: `WH_IN_${tag}` },
            messageTimestamp: Math.floor(Date.now() / 1000),
            message: { conversation: 'Webhook trigger' },
          },
        ],
      };
      await handler.handleMessagesUpsert(instA.id, ownerA.tenant.id, upsert);
      await handler.handleMessagesUpsert(instA.id, ownerA.tenant.id, upsert); // Duplicate!
    } finally {
      if (prevWorker === undefined) delete process.env.IS_WORKER_RUNTIME;
      else process.env.IS_WORKER_RUNTIME = prevWorker;
    }

    // Wait briefly for non-blocking dispatch
    await new Promise((r) => setTimeout(r, 150));

    const delivRes = await app.inject({
      method: 'GET',
      url: `/webhooks/${wh.id}/deliveries`,
      headers: { authorization: `Bearer ${ownerA.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
    });
    assert.equal(delivRes.statusCode, 200);
    assert.equal(delivRes.json().deliveries.length, 1);
    const deliveryId = delivRes.json().deliveries[0].id;

    // Cross-tenant delivery access rejected
    const crossDeliv = await app.inject({
      method: 'GET',
      url: `/webhooks/${wh.id}/deliveries`,
      headers: { authorization: `Bearer ${ownerB.accessToken}`, 'x-tenant-id': ownerB.tenant.id },
    });
    assert.equal(crossDeliv.statusCode, 404);

    // Deliver via WebhookProcessor & verify HMAC signature
    const processor = new WebhookProcessor(prisma, whSvc);
    await processor.process({ data: { tenantId: ownerA.tenant.id, webhookId: wh.id, deliveryId } });

    assert.equal(receivedRequests.length, 1);
    const req = receivedRequests[0];
    const ts = req.headers['x-whatsapi-timestamp'];
    const sig = req.headers['x-whatsapi-signature'];
    const expectedSig = `sha256=${createHmac('sha256', secret2).update(`${ts}.${req.body}`).digest('hex')}`;
    assert.equal(sig, expectedSig);

    // Test permanent failure (400) + manual retry + redirect blocking (302)
    await whSvc.dispatchEvent({
      tenantId: ownerA.tenant.id,
      instanceId: instA.id,
      eventType: 'MESSAGE_DELIVERED',
      idempotencyKey: `ack-test:${tag}`,
      payload: { status: 'DELIVERED' },
    });
    const list2 = await app.inject({
      method: 'GET',
      url: `/webhooks/${wh.id}/deliveries`,
      headers: { authorization: `Bearer ${ownerA.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
    });
    const ackDelivery = list2.json().deliveries.find((d) => d.eventType === 'MESSAGE_DELIVERED');
    assert.ok(ackDelivery);

    nextStatus = 400;
    await assert.rejects(
      processor.process({ data: { tenantId: ownerA.tenant.id, webhookId: wh.id, deliveryId: ackDelivery.id } }),
      (e) => e instanceof UnrecoverableError,
    );

    const retryRes = await app.inject({
      method: 'POST',
      url: `/webhooks/${wh.id}/deliveries/${ackDelivery.id}/retry`,
      headers: { authorization: `Bearer ${ownerA.accessToken}`, 'x-tenant-id': ownerA.tenant.id },
    });
    assert.equal(retryRes.statusCode, 200);

    nextLocation = 'http://169.254.169.254/latest';
    await assert.rejects(
      processor.process({ data: { tenantId: ownerA.tenant.id, webhookId: wh.id, deliveryId: ackDelivery.id } }),
      (e) => e instanceof UnrecoverableError,
    );
  } finally {
    whSvc.setAllowLocalhostForTests(false);
    await new Promise((resolve) => server.close(() => resolve()));
  }
});
