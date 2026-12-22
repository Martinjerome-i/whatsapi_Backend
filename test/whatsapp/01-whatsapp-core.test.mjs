import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigService } from '@nestjs/config';
import { initAuthCreds } from '@whiskeysockets/baileys';
import { WhatsAppAuthStateService } from '../../dist/modules/whatsapp/whatsapp-auth-state.service.js';
import { WhatsAppEngineConfig } from '../../dist/modules/whatsapp/whatsapp-engine.config.js';
import { WhatsAppInstanceLockService } from '../../dist/modules/whatsapp/whatsapp-instance-lock.service.js';
import { WhatsAppSocketManager } from '../../dist/modules/whatsapp/whatsapp-socket.manager.js';
import { WhatsAppModule } from '../../dist/modules/whatsapp/whatsapp.module.js';
import { prisma, uid } from '../auth/helpers/auth-test-harness.mjs';

const VALID_HEX_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const createdTenantIds = [];

before(async () => {
  await prisma.$connect();
});

after(async () => {
  if (createdTenantIds.length) {
    await prisma.tenant.deleteMany({ where: { id: { in: createdTenantIds } } });
  }
  await prisma.$disconnect();
});

function makeAuthStateService(hexKey = VALID_HEX_KEY) {
  const cfg = new ConfigService({ SESSION_ENCRYPTION_KEY: hexKey });
  const engineConfig = new WhatsAppEngineConfig(cfg);
  return new WhatsAppAuthStateService(prisma, engineConfig);
}

function createMockRedis() {
  const store = new Map();
  return {
    isReady: () => true,
    getClient: () => ({
      set: async (key, val, _px, ttlMs, _nx) => {
        const now = Date.now();
        const cur = store.get(key);
        if (cur && cur.expiresAt > now) {
          return null;
        }
        store.set(key, { val, expiresAt: now + ttlMs });
        return 'OK';
      },
      eval: async (script, _numKeys, key, token, ttlMs) => {
        const now = Date.now();
        const cur = store.get(key);
        if (!cur || cur.expiresAt <= now) {
          store.delete(key);
          return 0;
        }
        if (cur.val !== token) {
          return 0;
        }
        if (script.includes('PEXPIRE')) {
          cur.expiresAt = now + Number(ttlMs);
          return 1;
        }
        if (script.includes('DEL')) {
          store.delete(key);
          return 1;
        }
        return 0;
      },
    }),
    expireKey: (key) => {
      const cur = store.get(key);
      if (cur) cur.expiresAt = Date.now() - 1;
    },
  };
}

test('4.2-1 AES-256-GCM encryption/decryption, invalid key, and tamper rejection', () => {
  const svc = makeAuthStateService();
  const plaintext = JSON.stringify({ secret: 'baileys-creds-material', num: 42 });
  const encrypted = svc.encryptData(plaintext);

  assert.ok(encrypted.startsWith('v1:'));
  assert.equal(encrypted.includes('baileys-creds-material'), false);
  assert.equal(svc.decryptData(encrypted), plaintext);

  // Tamper ciphertext -> GCM auth tag verification fails
  const parts = encrypted.split(':');
  parts[3] = Buffer.from('tampered-data').toString('base64');
  assert.throws(() => svc.decryptData(parts.join(':')));

  // Invalid encryption key -> fails explicitly
  const badSvc = makeAuthStateService('too-short');
  assert.throws(() => badSvc.encryptData('hello'), /SESSION_ENCRYPTION_KEY/);
});

test('4.2-2 BufferJSON round-trip, PostgreSQL creds + Signal key batch UPSERT, and DB error propagation', async () => {
  const tag = uid('wa42');
  const tenant = await prisma.tenant.create({
    data: { name: `WA_${tag}`, slug: `wa-${tag}` },
  });
  createdTenantIds.push(tenant.id);

  const instance = await prisma.whatsappInstance.create({
    data: {
      tenantId: tenant.id,
      instanceCode: `${Date.now()}`.slice(-10),
      name: 'Core Test Instance',
    },
  });

  const svc = makeAuthStateService();
  const { state, saveCreds } = await svc.getAuthState(instance.id);

  assert.ok(Buffer.isBuffer(state.creds.noiseKey.private));
  const origNoisePub = Buffer.from(state.creds.noiseKey.public);

  await saveCreds();

  // Batch Signal key UPSERT with Buffer payloads
  await state.keys.set({
    'pre-key': {
      '1': { keyPair: { public: Buffer.from([1, 2, 3, 4]), private: Buffer.from([5, 6, 7, 8]) }, keyId: 1 },
      '2': { keyPair: { public: Buffer.from([9, 10]), private: Buffer.from([11, 12]) }, keyId: 2 },
    },
  });

  // Reload from fresh service instance (no L1 cache) -> verify BufferJSON round-trip
  const svc2 = makeAuthStateService();
  const reloaded = await svc2.getAuthState(instance.id);
  assert.ok(Buffer.isBuffer(reloaded.state.creds.noiseKey.public));
  assert.equal(Buffer.compare(reloaded.state.creds.noiseKey.public, origNoisePub), 0);

  const loadedKeys = await reloaded.state.keys.get('pre-key', ['1', '2']);
  assert.ok(Buffer.isBuffer(loadedKeys['1']?.keyPair?.public));
  assert.equal(loadedKeys['2']?.keyId, 2);

  // Delete key via null
  await reloaded.state.keys.set({ 'pre-key': { '2': null } });
  const svc3 = makeAuthStateService();
  const afterDel = await svc3.getAuthState(instance.id);
  const keysAfterDel = await afterDel.state.keys.get('pre-key', ['1', '2']);
  assert.ok(keysAfterDel['1']);
  assert.equal(keysAfterDel['2'], undefined);

  // DB failure propagation
  const failingPrisma = {
    whatsappAuthState: {
      upsert: async () => {
        throw new Error('DB write failed');
      },
    },
  };
  const failSvc = new WhatsAppAuthStateService(
    failingPrisma,
    new WhatsAppEngineConfig(new ConfigService({ SESSION_ENCRYPTION_KEY: VALID_HEX_KEY })),
  );
  await assert.rejects(() => failSvc.saveCreds(instance.id, initAuthCreds()), /DB write failed/);
});

test('4.2-3 Redis distributed lock acquisition, ownership, renewal, release, and expired recovery (mocked Redis)', async () => {
  const mockRedis = createMockRedis();
  const lockSvc = new WhatsAppInstanceLockService(mockRedis);
  const instanceId = uid('inst');

  // Worker 1 acquires lock
  const l1 = await lockSvc.acquireLock(instanceId, 5000);
  assert.equal(l1.acquired, true);
  assert.ok(l1.token);

  // Worker 2 concurrent acquisition fails
  const l2 = await lockSvc.acquireLock(instanceId, 5000);
  assert.equal(l2.acquired, false);
  assert.equal(l2.reason, 'already_locked');

  // Wrong token cannot renew or release
  assert.equal(await lockSvc.renewLock(instanceId, 'wrong-token', 5000), false);
  assert.equal(await lockSvc.releaseLock(instanceId, 'wrong-token'), false);

  // Owner token can renew and release
  assert.equal(await lockSvc.renewLock(instanceId, l1.token, 5000), true);
  assert.equal(await lockSvc.releaseLock(instanceId, l1.token), true);

  // Expired lock recovery
  const l3 = await lockSvc.acquireLock(instanceId, 5000);
  assert.equal(l3.acquired, true);
  mockRedis.expireKey(lockSvc.buildLockKey(instanceId));
  const l4 = await lockSvc.acquireLock(instanceId, 5000);
  assert.equal(l4.acquired, true);

  // Redis unavailable fails safely
  const offlineLockSvc = new WhatsAppInstanceLockService({
    isReady: () => false,
    getClient: () => null,
  });
  const offlineRes = await offlineLockSvc.acquireLock(instanceId, 5000);
  assert.equal(offlineRes.acquired, false);
  assert.equal(offlineRes.reason, 'redis_unavailable');
});

test('4.2-4 API/Worker runtime separation and WhatsAppSocketManager runtime guard', () => {
  const prev = process.env.IS_WORKER_RUNTIME;
  try {
    process.env.IS_WORKER_RUNTIME = 'false';
    const apiMod = WhatsAppModule.forRoot();
    assert.equal(apiMod.providers.includes(WhatsAppSocketManager), false);
    assert.throws(
      () => new WhatsAppSocketManager(prisma, null, makeAuthStateService(), new WhatsAppInstanceLockService({ isReady: () => false, getClient: () => null }), new WhatsAppEngineConfig(new ConfigService({})), null),
      /Worker runtime/,
    );

    process.env.IS_WORKER_RUNTIME = 'true';
    const workerMod = WhatsAppModule.forRoot();
    assert.equal(workerMod.providers.includes(WhatsAppSocketManager), true);
  } finally {
    if (prev === undefined) delete process.env.IS_WORKER_RUNTIME;
    else process.env.IS_WORKER_RUNTIME = prev;
  }
});
