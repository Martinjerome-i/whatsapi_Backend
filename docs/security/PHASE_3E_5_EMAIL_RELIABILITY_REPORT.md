# Phase 3E.5 — SMTP & Email Delivery Reliability Audit & Remediation Report

**Date:** 2026-12-22  
**Project:** `D:\GitHub\whatsappapi\whatsapi_Backend`  
**Stack:** NestJS 11 + Fastify 5 + PostgreSQL 17.4 + Prisma 6.19.3 + BullMQ + Nodemailer

---

## 1. Email Lifecycle Architecture

1. **Request / Trigger:** Application workflows (registration verification, password reset, workspace invitation, invitation accepted) call `EmailService.enqueueOrSendAsync(payload)`.
2. **Durable Outbox Persistence:** `EmailOutboxService.persistOutbox(payload)` atomically inserts a `PENDING` row in PostgreSQL `EmailOutbox` keyed by `idempotencyKey` (`dedupeKey` or generated UUID). Duplicate `idempotencyKey` collisions (`P2002`) return `{ outbox, deduplicated: true }`, and already-`SENT` or `PROCESSING` records short-circuit as `DEDUPLICATED`.
3. **Queue Dispatch (When Redis Ready):** If `EMAIL_QUEUE_ENABLED=true` and `RedisService.isReady()`, `EmailService` enqueues a BullMQ `send-email` job with `jobId: outbox.idempotencyKey`, `attempts: 5`, and exponential backoff (`1000ms`).
4. **Redis Unavailable Fallback:** If Redis is unavailable or `emailQueue.add` fails, `EmailService` records the queue-unavailable reason on the `EmailOutbox` row and returns `{ queued: false, queueUnavailable: true, status: 'PENDING_OUTBOX', outboxId }`. Nothing is lost or falsely reported as queued.
5. **Worker Delivery:**
   - **BullMQ Path (`EmailProcessor`):** Claims `EmailOutbox` (`PENDING -> PROCESSING`), sends via `EmailService.sendNow`, and marks `SENT` (or handles failure via `markAttemptFailed`).
   - **Outbox Poller Path (`src/worker.ts` -> `EmailService.processOutboxBatch`):** Periodically recovers stale `PROCESSING` locks (`lockedAt < now - 120s`), queries due `PENDING` rows (`nextAttemptAt <= now`), claims atomically, and delivers via SMTP.

---

## 2. `EmailOutbox` State Machine

Enforced in `src/modules/email/email-outbox.service.ts`:

- `PENDING` -> `PROCESSING`: Atomic `updateMany({ where: { id, status: 'PENDING', ...(respectNextAttemptAt ? { nextAttemptAt: { lte: now } } : {}) } })`. Prevents concurrent workers from claiming the same row and enforces scheduled backoff when polling.
- `PROCESSING` -> `SENT`: Atomic `updateMany({ where: { id, status: 'PROCESSING' } })` sets `sentAt` and clears `lockedAt` and `lastError`.
- `PROCESSING` / `PENDING` -> `PENDING` or `DEAD_LETTER`: Transactional `markAttemptFailed(outboxId, errorMessage, permanent)`:
  - `SENT` and `DEAD_LETTER` are terminal for automatic processing (never overwritten).
  - Permanent errors (`permanent === true`) or `attempts + 1 >= maxAttempts` transition immediately to `DEAD_LETTER`.
  - Transient errors transition back to `PENDING` with bounded exponential backoff + ±20% jitter (`min(5000 * 2^attempts, 300_000) * [0.8..1.2]`).
- `PROCESSING` (stale) -> `PENDING`: `recoverStaleProcessing(120_000)` resets crashed worker locks older than 120s.
- `DEAD_LETTER` -> `PENDING`: Explicit administrative recovery via `requeueDeadLetter(outboxId)`.

---

## 3. SMTP Failure Classification

Implemented in `src/modules/email/smtp-error-classifier.ts` (`classifySmtpError`):

- **PERMANENT (no retry; immediate `DEAD_LETTER` / `UnrecoverableError` in BullMQ / immediate abort in `sendWithRetry`):**
  - `EAUTH` or SMTP `535` (authentication failure)
  - SMTP `5xx` (`500–599`, e.g. `550` invalid recipient, `551`, `552`, `553`, `554`)
  - Configuration / payload errors (`SMTP_HOST is not configured`, `SMTP_FROM_EMAIL is not configured`, `SMTP is disabled`, `No recipients defined`, `Invalid login`)
- **TRANSIENT (bounded retry with exponential backoff + jitter):**
  - SMTP `4xx` (`400–499`, e.g. `421`, `450`, `451`, `452`)
  - Network/socket errors (`ECONNREFUSED`, `ETIMEDOUT`, `ESOCKET`, `ECONNRESET`, `EPIPE`, `EHOSTUNREACH`, `ENOTFOUND`, `EAI_AGAIN`)
  - Timeouts/disconnects during `DATA` are tagged `[AMBIGUOUS_DELIVERY]` for operational visibility.

---

## 4. Duplicate Delivery Prevention & At-Least-Once Policy

- **Important:** Standard SMTP does not provide distributed two-phase commit or exactly-once delivery guarantees. If an SMTP server accepts `DATA` (`250 OK`) and the worker crashes or times out before `markSent` commits in PostgreSQL, the outbox row remains `PROCESSING` (and recovers to `PENDING` after 120s), resulting in **at-least-once delivery**.
- **Mitigations Implemented:**
  1. Unique `EmailOutbox.idempotencyKey` prevents duplicate outbox creation.
  2. BullMQ `jobId: outbox.idempotencyKey` prevents duplicate queue jobs.
  3. Atomic `claimForProcessing` (`updateMany` on `status = 'PENDING'`) prevents two workers from claiming the same outbox row concurrently.
  4. `EmailService.sendNow` attaches a deterministic RFC 5322 `Message-ID` header derived from `SHA-256(dedupeKey)` and the sender domain (`<hash@domain>`) so receiving mail servers can correlate or deduplicate retried deliveries.

---

## 5. Worker Recovery & Graceful Shutdown

- `src/worker.ts` drains active outbox polling batches on `SIGTERM` / `SIGINT` before calling `app.close()`.
- `EmailService` implements `OnModuleDestroy` to close its Nodemailer transporter cleanly on shutdown.
- Stale `PROCESSING` locks left by crashed workers are automatically recovered to `PENDING` by `recoverStaleProcessing()`.

---

## 6. Email Observability

`EmailOutboxService.getMetrics()` (exposed via `GET /email/health`, protected by `TenantGuard` + `RolesGuard('OWNER', 'ADMIN')`) reports:
- `pendingCount`, `processingCount`, `sentCount`, `deadLetterCount`
- `oldestPendingAgeSeconds` (`number | null`)
- `lastFailure` (`{ occurredAt, status, error }` truncated to 200 chars, or `null`)
- `smtp` connection status (`verifyConnection()`) and `redis` health (`pingHealth()`)
- **Secret & PII protection:** SMTP passwords, recipient email addresses, and email bodies/tokens are never exposed in health responses.

---

## 7. Verification Results

Executed in `D:\GitHub\whatsappapi\whatsapi_Backend`:

| Check | Result | Notes |
| :--- | :--- | :--- |
| `npx prisma validate` | Passed | Exit code `0` |
| `npx prisma generate` | Passed | Prisma Client v6.19.3 |
| `npx tsc --noEmit` | Passed | Exit code `0` |
| `npm run build` | Passed | `nest build` exit code `0` |
| Full Integration & Security Suite (`test/auth/*.test.mjs`, `test/database/*.test.mjs`, `test/email/*.test.mjs`, `test/security/*.test.mjs`, `test/security/tenant-isolation/*.test.mjs`, `test/tenants/*.test.mjs`) | **42 / 42 Passed** | `0` failed, `0` skipped, `0` cancelled |
| Fastify API Runtime Boot | Passed | `FASTIFY_API_OK fastify` |
| Worker Application Context Boot | Passed | `WORKER_CTX_OK` |
| Live Redis BullMQ Integration | **NOT VERIFIED** | Local Redis (`127.0.0.1:6379`) is offline (`ECONNREFUSED`); BullMQ enqueue/processor tests used deterministic mocks alongside real PostgreSQL and a real local TCP SMTP test server. |
| Live External SMTP Provider Delivery | **NOT VERIFIED** | No external SMTP credentials configured; tested against real local TCP SMTP server (`test/email/helpers/local-smtp-server.mjs`). |

---

## 8. Files Created / Modified

### Created
- `src/modules/email/smtp-error-classifier.ts`
- `test/email/03-email-reliability-audit.test.mjs`
- `docs/security/PHASE_3E_5_EMAIL_RELIABILITY_REPORT.md`

### Modified
- `src/modules/email/email-outbox.service.ts`
- `src/modules/email/email.service.ts`
- `src/modules/email/email.processor.ts`
- `test/email/helpers/local-smtp-server.mjs`
