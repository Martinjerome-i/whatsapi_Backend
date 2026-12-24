import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HealthController } from '../../dist/modules/health/health.controller.js';
import { WorkerRuntimeService } from '../../dist/modules/health/worker-runtime.service.js';
import { RedisService } from '../../dist/modules/redis/redis.service.js';
import { WhatsAppSessionRecoveryService } from '../../dist/modules/whatsapp/whatsapp-session-recovery.service.js';

test('5.3-1 WorkerRuntimeService guards non-worker mode, avoids duplicate timers, and drains on destroy', async () => {
  const prevWorker = process.env.IS_WORKER_RUNTIME;
  try {
    process.env.IS_WORKER_RUNTIME = 'false';
    const mockConfig = { get: (_k, d) => d };
    const mockHb = { workerInstanceId: 'w-1', recordHeartbeat: async () => true };
    const mockMetrics = { recordEmailBatch: () => {} };

    assert.throws(
      () => new WorkerRuntimeService(mockConfig, mockHb, mockMetrics),
      /worker runtime is enabled/,
    );

    process.env.IS_WORKER_RUNTIME = 'true';
    const statuses = [];
    const svc = new WorkerRuntimeService(
      { get: (_k, _d) => 60_000 },
      { workerInstanceId: 'w-1', recordHeartbeat: async (s) => { statuses.push(s); return true; } },
      mockMetrics,
      { processOutboxBatch: async () => ({ processed: 0, sent: 0, failed: 0 }) },
      { recoverPendingMessages: async () => ({ attempted: 0, recovered: 0, skipped: 0, failed: 0, redisUnavailable: false }) },
    );

    await svc.onApplicationBootstrap();
    // Second bootstrap call must be a no-op (no duplicate timers or duplicate initial heartbeat)
    await svc.onApplicationBootstrap();
    assert.deepEqual(statuses, ['running']);

    await svc.onModuleDestroy();
    assert.deepEqual(statuses, ['running', 'stopping', 'stopped']);
  } finally {
    if (prevWorker === undefined) delete process.env.IS_WORKER_RUNTIME;
    else process.env.IS_WORKER_RUNTIME = prevWorker;
  }
});

test('5.3-2 RedisService.pingHealth enables when WA_QUEUE_ENABLED=true without EMAIL_QUEUE_ENABLED', async () => {
  const cfg = {
    get: (k, d) => {
      if (k === 'WA_QUEUE_ENABLED') return true;
      if (k === 'EMAIL_QUEUE_ENABLED') return false;
      return d;
    },
  };
  const svc = new RedisService(cfg);
  // Inject mocked ready client directly without connecting to any external Redis
  svc.client = { status: 'ready', ping: async () => 'PONG', disconnect: () => {}, quit: async () => 'OK' };

  const res = await svc.pingHealth();
  assert.equal(res.ok, true);
  assert.equal(res.enabled, true);
  assert.equal(res.status, 'ready');
});

test('5.3-3 HealthController reports combined runtime and isolates SELECT 1 from heartbeat failure', async () => {
  const prevMode = process.env.APP_RUNTIME_MODE;
  const prevWorker = process.env.IS_WORKER_RUNTIME;
  try {
    process.env.APP_RUNTIME_MODE = 'combined';
    process.env.IS_WORKER_RUNTIME = 'true';

    const ctrl = new HealthController(
      { $queryRaw: async () => [{ '?column?': 1 }] },
      { pingHealth: async () => ({ ok: true, enabled: true, status: 'ready' }) },
      { get: (_k, d) => d },
      {
        isHeartbeatRequired: () => false,
        getHeartbeatSummary: async () => {
          const err = new Error('relation app_settings does not exist');
          err.code = 'P2021';
          throw err;
        },
      },
    );

    const live = ctrl.live();
    assert.equal(live.status, 'ok');
    assert.equal(live.runtime, 'combined');

    const ready = await ctrl.ready();
    assert.equal(ready.status, 'ready');
    assert.equal(ready.runtime, 'combined');
    assert.equal(ready.checks.database.ok, true);
    assert.equal(ready.checks.redis.ok, true);
  } finally {
    if (prevMode === undefined) delete process.env.APP_RUNTIME_MODE;
    else process.env.APP_RUNTIME_MODE = prevMode;
    if (prevWorker === undefined) delete process.env.IS_WORKER_RUNTIME;
    else process.env.IS_WORKER_RUNTIME = prevWorker;
  }
});

test('5.3-4 WhatsAppSessionRecoveryService waits for Redis readiness before recovering sessions', async () => {
  const prevWorker = process.env.IS_WORKER_RUNTIME;
  try {
    process.env.IS_WORKER_RUNTIME = 'true';
    let waited = false;
    let ready = false;
    let queried = false;

    const svc = new WhatsAppSessionRecoveryService(
      {
        whatsappInstance: {
          findMany: async () => {
            queried = true;
            return [];
          },
        },
      },
      {
        isWhatsAppQueueEnabled: () => true,
        isReady: () => ready,
        waitUntilReady: async () => {
          waited = true;
          ready = true;
          return true;
        },
      },
      { startSocket: async () => {} },
    );

    svc.onApplicationBootstrap();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(waited, true);
    assert.equal(queried, true);
  } finally {
    if (prevWorker === undefined) delete process.env.IS_WORKER_RUNTIME;
    else process.env.IS_WORKER_RUNTIME = prevWorker;
  }
});
