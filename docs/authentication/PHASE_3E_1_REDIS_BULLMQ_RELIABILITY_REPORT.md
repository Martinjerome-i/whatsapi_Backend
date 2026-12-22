# PHASE 3E.1 — Redis & BullMQ Reliability and Email Job Durability Report

## 1. Architecture Summary
Replaced the Phase 3D in-memory async email fallback with a **centralized `RedisModule` + PostgreSQL Transactional Outbox (`EmailOutbox`) + BullMQ `email` Queue** architecture:

- **Centralized Redis (`src/modules/redis/`):**
  - `buildRedisOptions()` configures `connectTimeout` (`5000ms`), `maxRetriesPerRequest: null` (BullMQ requirement), `enableReadyCheck: true`, `lazyConnect: true`, and bounded `retryStrategy` (`min(times * 250, 5000)`).
  - `RedisService` manages a single shared `ioredis` client with error/ready/reconnecting logging, `pingHealth()`, and graceful `quit()`/`disconnect()` on `OnModuleDestroy`.
- **PostgreSQL `EmailOutbox` (`20261221223000_phase3e1_email_outbox`):**
  - Every outbound email is persisted to `EmailOutbox` (`PENDING`) with a unique `idempotencyKey` **before** attempting BullMQ enqueue.
  - If Redis/BullMQ is unavailable or disabled, `EmailService.enqueueOrSendAsync()` records the reason in `EmailOutbox.lastError` and returns `{ queued: false, queueUnavailable: true, status: 'PENDING_OUTBOX' }` — never silently dropping jobs in memory and never falsely reporting queued/delivered.
- **BullMQ Durability & Worker (`EmailProcessor`, `src/worker.ts`):**
  - `EmailProcessor` is registered **only** when `IS_WORKER_RUNTIME === 'true'` and `EMAIL_QUEUE_ENABLED === 'true'` (API runtime never runs queue workers).
  - Jobs use `jobId: outbox.idempotencyKey`, `attempts: 5`, exponential backoff (`1000ms`), `removeOnComplete: { count: 100 }`, `removeOnFail: { count: 500 }`, and configurable `EMAIL_WORKER_CONCURRENCY` (default `5`).
  - `src/worker.ts` runs a periodic outbox recovery poller (`recoverStaleProcessing()` + `processOutboxBatch()`) and drains active batches gracefully on `SIGTERM`/`SIGINT`.

---

## 2. Verification & Limitations
- **Real Redis Integration:** **NOT VERIFIED** against a live Redis server (`127.0.0.1:6379` was offline `ECONNREFUSED` during local execution).
- **Verified with Real PostgreSQL + Local TCP SMTP Server + Deterministic BullMQ Mocks:**
  - Redis unavailable → `EmailOutbox` persistence & explicit `queueUnavailable: true`
  - BullMQ mock enqueue, `jobId` deduplication, `EmailProcessor` claiming & `SENT` transition
  - Stale `PROCESSING` lock recovery (`recoverStaleProcessing`)
  - Transient `421` retry & permanent `DEAD_LETTER` transition
  - `GET /email/health` reporting `{ ok, smtp, redis, outbox }`
