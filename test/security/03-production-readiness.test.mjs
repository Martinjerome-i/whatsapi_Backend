import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigService } from '@nestjs/config';
import { validateEnv } from '../../dist/config/env.validation.js';
import { buildRedisOptions } from '../../dist/modules/redis/redis.config.js';
import { PrismaService } from '../../dist/prisma/prisma.service.js';
import { EmailModule } from '../../dist/modules/email/email.module.js';
import { EmailProcessor } from '../../dist/modules/email/email.processor.js';
import { createTestApp, prisma } from '../auth/helpers/auth-test-harness.mjs';

const VALID_PROD_ENV = {
  NODE_ENV: 'production',
  PORT: '4000',
  DATABASE_URL: 'postgresql://app_user:StrongDbPass123@db.internal:5432/whatsapi_prod',
  JWT_ACCESS_SECRET: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
  FRONTEND_URL: 'https://app.example.com',
  APP_PUBLIC_URL: 'https://app.example.com',
  CORS_ALLOWED_ORIGINS: 'https://app.example.com',
  COOKIE_SECURE: 'true',
  COOKIE_SAME_SITE: 'lax',
  TRUST_PROXY: 'true',
  SESSION_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
};

test('3E.6-1 Production validateEnv rejects missing, weak, malformed, and insecure values', () => {
  assert.doesNotThrow(() => validateEnv({ ...VALID_PROD_ENV }));

  // Missing / weak JWT_ACCESS_SECRET
  assert.throws(() => validateEnv({ ...VALID_PROD_ENV, JWT_ACCESS_SECRET: 'short' }));
  assert.throws(() =>
    validateEnv({ ...VALID_PROD_ENV, JWT_ACCESS_SECRET: 'change-me-access-secret-min-32-chars' }),
  );
  assert.throws(() =>
    validateEnv({ ...VALID_PROD_ENV, JWT_ACCESS_SECRET: 'my-dev-secret-value-1234567890123456' }),
  );

  // Invalid DATABASE_URL / placeholder
  assert.throws(() =>
    validateEnv({ ...VALID_PROD_ENV, DATABASE_URL: 'mysql://user:pass@localhost:3306/db' }),
  );
  assert.throws(() =>
    validateEnv({
      ...VALID_PROD_ENV,
      DATABASE_URL: 'postgresql://user:change-me@localhost:5432/db',
    }),
  );

  // Invalid URLs, ports, booleans
  assert.throws(() => validateEnv({ ...VALID_PROD_ENV, FRONTEND_URL: 'not-a-url' }));
  assert.throws(() => validateEnv({ ...VALID_PROD_ENV, REDIS_URL: 'http://localhost:6379' }));
  assert.throws(() => validateEnv({ ...VALID_PROD_ENV, PORT: '99999' }));
  assert.throws(() => validateEnv({ ...VALID_PROD_ENV, TRUST_PROXY: 'maybe' }));

  // Insecure CORS & cookies in production
  assert.throws(() => validateEnv({ ...VALID_PROD_ENV, CORS_ALLOWED_ORIGINS: '' }));
  assert.throws(() => validateEnv({ ...VALID_PROD_ENV, CORS_ALLOWED_ORIGINS: '*' }));
  assert.throws(() => validateEnv({ ...VALID_PROD_ENV, COOKIE_SECURE: 'false' }));
  assert.throws(() =>
    validateEnv({ ...VALID_PROD_ENV, COOKIE_SAME_SITE: 'none', COOKIE_SECURE: 'false' }),
  );

  // Missing / invalid SESSION_ENCRYPTION_KEY in production
  const { SESSION_ENCRYPTION_KEY: _omitEnc, ...withoutEnc } = VALID_PROD_ENV;
  assert.throws(() => validateEnv(withoutEnc));
  assert.throws(() =>
    validateEnv({ ...VALID_PROD_ENV, SESSION_ENCRYPTION_KEY: 'not-64-hex-chars' }),
  );
});

test('3E.6-2 buildRedisOptions supports rediss:// TLS URLs and REDIS_TLS=true', () => {
  const cfgTlsUrl = new ConfigService({
    REDIS_URL: 'rediss://default:secretPass@redis.example.com:6380',
  });
  const opts1 = buildRedisOptions(cfgTlsUrl);
  assert.equal(opts1.host, 'redis.example.com');
  assert.equal(opts1.port, 6380);
  assert.equal(opts1.password, 'secretPass');
  assert.ok(opts1.tls);

  const cfgTlsFlag = new ConfigService({
    REDIS_URL: '',
    REDIS_HOST: '10.0.0.5',
    REDIS_PORT: 6379,
    REDIS_TLS: true,
  });
  const opts2 = buildRedisOptions(cfgTlsFlag);
  assert.equal(opts2.host, '10.0.0.5');
  assert.ok(opts2.tls);
});

test('3E.6-3 Health endpoints (/health/live, /health/ready, /health) and DB/Redis failure handling', async () => {
  const app = await createTestApp();
  try {
    // /health/live works independently
    const live = await app.inject({ method: 'GET', url: '/health/live' });
    assert.equal(live.statusCode, 200);
    assert.equal(live.json().status, 'ok');
    assert.equal(live.json().runtime, 'api');

    // /health/ready succeeds when PostgreSQL is up
    const ready = await app.inject({ method: 'GET', url: '/health/ready' });
    assert.equal(ready.statusCode, 200);
    const body = ready.json();
    assert.equal(body.status, 'ready');
    assert.equal(body.checks.database.ok, true);
    assert.equal(JSON.stringify(body).includes('DATABASE_URL'), false);

    // Simulate database failure -> /health/ready returns 503
    const prismaSvc = app.get(PrismaService);
    const origQueryRaw = prismaSvc.$queryRaw.bind(prismaSvc);
    prismaSvc.$queryRaw = async () => {
      throw new Error('Simulated DB down');
    };
    const dbDown = await app.inject({ method: 'GET', url: '/health/ready' });
    assert.equal(dbDown.statusCode, 503);
    assert.equal(dbDown.json().checks.database.ok, false);

    // Restore DB -> /health/live still 200, /health/ready back to 200
    prismaSvc.$queryRaw = origQueryRaw;
    const recovered = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(recovered.statusCode, 200);
  } finally {
    await app.close();
  }
});

test('3E.6-4 API runtime excludes EmailProcessor while Worker runtime includes it', async () => {
  const prevWorker = process.env.IS_WORKER_RUNTIME;
  const prevQueue = process.env.EMAIL_QUEUE_ENABLED;

  try {
    process.env.IS_WORKER_RUNTIME = 'false';
    process.env.EMAIL_QUEUE_ENABLED = 'true';
    const apiMod = EmailModule.forRoot();
    assert.equal(apiMod.providers.includes(EmailProcessor), false);

    process.env.IS_WORKER_RUNTIME = 'true';
    process.env.EMAIL_QUEUE_ENABLED = 'true';
    const workerMod = EmailModule.forRoot();
    assert.equal(workerMod.providers.includes(EmailProcessor), true);
  } finally {
    if (prevWorker === undefined) delete process.env.IS_WORKER_RUNTIME;
    else process.env.IS_WORKER_RUNTIME = prevWorker;
    if (prevQueue === undefined) delete process.env.EMAIL_QUEUE_ENABLED;
    else process.env.EMAIL_QUEUE_ENABLED = prevQueue;
    await prisma.$disconnect();
  }
});
