import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigService } from '@nestjs/config';
import { RateLimitService } from '../../dist/modules/rate-limit/rate-limit.service.js';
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

test('2.1 RateLimitService: safe hashed keys, atomic Redis mock, fail-closed policy, and window expiry', async () => {
  const cfg = new ConfigService({
    RATE_LIMIT_ENABLED: true,
    RATE_LIMIT_REDIS_REQUIRED: false,
    RATE_LIMIT_KEY_PREFIX: '',
  });
  const evalCalls = [];
  const counts = new Map();
  const mockRedis = {
    getClient: () => ({
      eval: async (_script, _numKeys, key, windowMs) => {
        evalCalls.push({ key, windowMs });
        const next = (counts.get(key) ?? 0) + 1;
        counts.set(key, next);
        return [next, Number(windowMs)];
      },
    }),
    isReady: () => true,
  };

  const svc = new RateLimitService(cfg, mockRedis);
  const safeKey = svc.buildSafeKey('auth_login', 'ip', 'sensitive@email.com');
  assert.ok(!safeKey.includes('sensitive@email.com'));
  assert.match(safeKey, /^rl:v1:auth_login:ip:[0-9a-f]{24}$/);

  const r1 = await svc.consume({
    category: 'auth_login',
    scopeType: 'ip',
    identifier: '10.0.0.1',
    limit: 2,
    windowSeconds: 60,
    sensitive: true,
  });
  assert.equal(r1.allowed, true);
  assert.equal(r1.mode, 'redis');
  assert.equal(r1.remaining, 1);

  // Concurrent burst with limit=2 -> 2 allowed, 2 denied
  const burst = await Promise.all([
    svc.consume({ category: 'burst', scopeType: 'ip', identifier: '10.0.0.2', limit: 2, windowSeconds: 60 }),
    svc.consume({ category: 'burst', scopeType: 'ip', identifier: '10.0.0.2', limit: 2, windowSeconds: 60 }),
    svc.consume({ category: 'burst', scopeType: 'ip', identifier: '10.0.0.2', limit: 2, windowSeconds: 60 }),
    svc.consume({ category: 'burst', scopeType: 'ip', identifier: '10.0.0.2', limit: 2, windowSeconds: 60 }),
  ]);
  assert.equal(burst.filter((b) => b.allowed).length, 2);
  assert.equal(burst.filter((b) => !b.allowed).length, 2);

  // Window expiry in local fallback (1s window)
  const offlineRedis = { getClient: () => null, isReady: () => false };
  const fallbackSvc = new RateLimitService(cfg, offlineRedis);
  const f1 = await fallbackSvc.consume({ category: 'win', scopeType: 'ip', identifier: '1.1.1.1', limit: 1, windowSeconds: 1 });
  const f2 = await fallbackSvc.consume({ category: 'win', scopeType: 'ip', identifier: '1.1.1.1', limit: 1, windowSeconds: 1 });
  assert.equal(f1.allowed, true);
  assert.equal(f2.allowed, false);
  assert.equal(f2.mode, 'local_fallback');
  await new Promise((r) => setTimeout(r, 1100));
  const f3 = await fallbackSvc.consume({ category: 'win', scopeType: 'ip', identifier: '1.1.1.1', limit: 1, windowSeconds: 1 });
  assert.equal(f3.allowed, true);

  // RATE_LIMIT_REDIS_REQUIRED=true rejects sensitive endpoints when Redis unavailable
  const strictCfg = new ConfigService({ RATE_LIMIT_ENABLED: true, RATE_LIMIT_REDIS_REQUIRED: true });
  const strictSvc = new RateLimitService(strictCfg, offlineRedis);
  const s1 = await strictSvc.consume({
    category: 'auth_login',
    scopeType: 'ip',
    identifier: '2.2.2.2',
    limit: 5,
    windowSeconds: 60,
    sensitive: true,
  });
  assert.equal(s1.allowed, false);
  assert.equal(s1.mode, 'redis_required_unavailable');
});

test('2.2 HTTP endpoints enforce 429 + Retry-After, per-user isolation, and ignore spoofed X-Forwarded-For', async () => {
  const tag = uid('rl');

  // Register 2 users (and test per-user isolation on resend-verification)
  const r1 = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `u1_${tag}@example.com`, password: 'StrongPassword!123', fullName: 'U1' },
  });
  const r2 = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `u2_${tag}@example.com`, password: 'StrongPassword!123', fullName: 'U2' },
  });
  const u1 = r1.json();
  const u2 = r2.json();
  createdUserIds.push(u1.user.id, u2.user.id);
  createdTenantIds.push(u1.tenant.id, u2.tenant.id);

  // Registration rate limit (5/min per IP): 2 used above, 3 more -> 6th returns 429 + Retry-After
  for (let i = 0; i < 3; i++) {
    const tmp = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email: `extra${i}_${tag}@example.com`, password: 'StrongPassword!123', fullName: 'Ex' },
    });
    assert.equal(tmp.statusCode, 201);
    createdUserIds.push(tmp.json().user.id);
    createdTenantIds.push(tmp.json().tenant.id);
  }
  const reg429 = await app.inject({
    method: 'POST',
    url: '/auth/register',
    headers: { 'x-forwarded-for': '203.0.113.99' }, // Spoofed XFF must NOT bypass limit
    payload: { email: `blocked_${tag}@example.com`, password: 'StrongPassword!123', fullName: 'Blk' },
  });
  assert.equal(reg429.statusCode, 429);
  assert.ok(Number(reg429.headers['retry-after']) >= 1);

  // Forgot-password rate limit (3/min per IP)
  for (let i = 0; i < 3; i++) {
    const fg = await app.inject({
      method: 'POST',
      url: '/auth/forgot-password',
      payload: { email: `nobody_${tag}@example.com` },
    });
    assert.equal(fg.statusCode, 200);
  }
  const fg429 = await app.inject({
    method: 'POST',
    url: '/auth/forgot-password',
    payload: { email: `nobody_${tag}@example.com` },
  });
  assert.equal(fg429.statusCode, 429);
  assert.ok(fg429.headers['retry-after']);

  // Per-user isolation: u1 hits resend-verification limit (3/min), u2 still succeeds!
  for (let i = 0; i < 3; i++) {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/resend-verification',
      headers: { authorization: `Bearer ${u1.accessToken}` },
    });
    assert.equal(res.statusCode, 200);
  }
  const u1Blocked = await app.inject({
    method: 'POST',
    url: '/auth/resend-verification',
    headers: { authorization: `Bearer ${u1.accessToken}` },
  });
  assert.equal(u1Blocked.statusCode, 429);

  const u2Allowed = await app.inject({
    method: 'POST',
    url: '/auth/resend-verification',
    headers: { authorization: `Bearer ${u2.accessToken}` },
  });
  assert.equal(u2Allowed.statusCode, 200);

  // Invitation rate limit per tenant (10/min -> 11th returns 429)
  for (let i = 0; i < 10; i++) {
    const inv = await app.inject({
      method: 'POST',
      url: `/tenants/${u1.tenant.id}/invitations`,
      headers: { authorization: `Bearer ${u1.accessToken}` },
      payload: { email: `inv${i}_${tag}@example.com`, role: 'MEMBER' },
    });
    assert.equal(inv.statusCode, 201);
  }
  const inv429 = await app.inject({
    method: 'POST',
    url: `/tenants/${u1.tenant.id}/invitations`,
    headers: { authorization: `Bearer ${u1.accessToken}` },
    payload: { email: `inv10_${tag}@example.com`, role: 'MEMBER' },
  });
  assert.equal(inv429.statusCode, 429);
});
