# Phase 3E.3 — Distributed Rate Limiting & Abuse Prevention Report

**Date:** 2026-12-21  
**Project:** `D:\GitHub\whatsappapi\whatsapi_Backend`  
**Stack:** NestJS 11 + Fastify 5 + PostgreSQL 17.4 + Prisma 6.19.3 + Redis (`ioredis`)

---

## 1. Rate-Limiting Architecture

Replaced `@nestjs/throttler` (in-memory single-process throttling) with a dedicated global `RateLimitModule` (`src/modules/rate-limit/`) that supports per-IP, per-user, per-tenant, and `ip_or_user` rate-limit scopes backed by the existing `RedisService` client.

- **Single Redis Client:** `RateLimitService` reuses `RedisService.getClient()` and `RedisService.isReady()`—no second Redis client is created.
- **Guard Execution Order (`src/app.module.ts`):**
  1. `JwtAuthGuard` (registered first as `APP_GUARD` so `request.user?.userId` is populated on authenticated routes)
  2. `RateLimitGuard` (registered second as `APP_GUARD`)
- **Decorators (`src/modules/rate-limit/rate-limit.decorator.ts`):**
  - `@RateLimit(policy)` — configures `category`, `scope` (`'ip' | 'user' | 'tenant' | 'ip_or_user'`), `defaultLimit`, `defaultWindowSeconds`, optional `limitEnvKey`/`windowEnvKey`, and `sensitive` flag.
  - `@SkipRateLimit()` — opts an endpoint out of rate limiting.
- **Default Policy (`DEFAULT_POLICY` in `RateLimitGuard`):** `category: 'global_default'`, `scope: 'ip_or_user'`, `defaultLimit: 60`, `defaultWindowSeconds: 60`, `sensitive: false`.
- **Standard Response Headers:** Every rate-limited response sets `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset`. Exceeded limits set `Retry-After` (in seconds) and return `429 Too Many Requests` (or `503 Service Unavailable` when `RATE_LIMIT_REDIS_REQUIRED=true` on a `sensitive: true` endpoint while Redis is unavailable).

---

## 2. Atomic Redis Counter & Safe Key Design

In `src/modules/rate-limit/rate-limit.service.ts`:

- **Atomic Lua Script (`ATOMIC_INCR_LUA`):**
  ```lua
  local current = redis.call('INCR', KEYS[1])
  if current == 1 then
    redis.call('PEXPIRE', KEYS[1], ARGV[1])
  end
  local ttl = redis.call('PTTL', KEYS[1])
  return {current, ttl}
  ```
  Eliminates race conditions between `INCR` and `PEXPIRE` under concurrent requests.
- **Safe Hashed Keys:** `buildSafeKey(category, scopeType, rawIdentifier)` produces `rl:v1:<category>:<scopeType>:<sha256_24>`, ensuring raw IP addresses, user IDs, tenant IDs, emails, or tokens are never stored in Redis keys.

---

## 3. Endpoint-Specific Rate-Limit Policies

| Endpoint | Category | Scope | Default Limit / Window | Env Override Keys | Sensitive |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `POST /auth/register` | `auth_register` | `ip` | 5 / 60s | `AUTH_REGISTER_LIMIT`, `AUTH_REGISTER_WINDOW_SECONDS` | Yes |
| `POST /auth/login` | `auth_login` | `ip` | 5 / 60s | `AUTH_LOGIN_LIMIT`, `AUTH_LOGIN_WINDOW_SECONDS` | Yes |
| `POST /auth/refresh` | `auth_refresh` | `ip` | 20 / 60s | — | Yes |
| `POST /auth/change-password` | `auth_change_password` | `user` | 5 / 60s | — | Yes |
| `POST /auth/verify-email` | `email_verify` | `ip` | 10 / 60s | — | Yes |
| `POST /auth/resend-verification` | `email_resend` | `user` | 3 / 60s | `EMAIL_RESEND_LIMIT`, `EMAIL_RESEND_WINDOW_SECONDS` | Yes |
| `POST /auth/forgot-password` | `auth_forgot_password` | `ip` | 3 / 60s | `AUTH_PASSWORD_RESET_LIMIT`, `AUTH_PASSWORD_RESET_WINDOW_SECONDS` | Yes |
| `POST /auth/reset-password` | `auth_reset_password` | `ip` | 3 / 60s | `AUTH_PASSWORD_RESET_LIMIT`, `AUTH_PASSWORD_RESET_WINDOW_SECONDS` | Yes |
| `POST /tenants` | `tenant_create` | `user` | 10 / 60s | — | No |
| `POST /tenants/:tenantId/members` | `tenant_members` | `tenant` | 20 / 60s | — | No |
| `PATCH /tenants/:tenantId/members/:membershipId` | `tenant_members` | `tenant` | 20 / 60s | — | No |
| `DELETE /tenants/:tenantId/members/:membershipId` | `tenant_members` | `tenant` | 20 / 60s | — | No |
| `POST /tenants/:tenantId/invitations` | `tenant_invitations` | `tenant` | 10 / 60s | `INVITATION_LIMIT`, `INVITATION_WINDOW_SECONDS` | Yes |
| `POST /invitations/accept` | `invitation_accept` | `user` | 10 / 60s | — | Yes |

---

## 4. Redis Failure & Degraded-Mode Policy

- **Default (`RATE_LIMIT_REDIS_REQUIRED=false`):** When `RedisService` is unavailable or `eval` fails, `RateLimitService` logs a single degraded-mode warning (`Rate limiter running in degraded single-instance fallback mode (Redis unavailable)`) and falls back to a bounded in-memory `localCounters` map (with periodic expired-entry pruning above 10,000 keys). When Redis recovers, it logs recovery and clears the degraded flag.
  - **Limitation:** Local emergency fallback is per-process and is **not** globally consistent across multiple API instances.
- **Strict Fail-Closed (`RATE_LIMIT_REDIS_REQUIRED=true`):** Requests to endpoints marked `sensitive: true` return `mode: 'redis_required_unavailable'`, causing `RateLimitGuard` to throw `503 Service Unavailable` with `Retry-After: 30` instead of falling back to per-instance memory.

---

## 5. Proxy & IP Spoofing Protection

- `src/main.ts` configures Fastify `trustProxy` from `process.env.TRUST_PROXY === 'true'` (default `false` in `src/config/env.validation.ts` and `.env.example`).
- When `TRUST_PROXY=false`, Fastify ignores spoofed `X-Forwarded-For` headers and uses the actual socket `request.ip`.
- Verified in `test/security/02-rate-limiting-abuse.test.mjs` (`2.2`) that rotating `X-Forwarded-For` headers does not bypass `POST /auth/login` rate limiting.
- In production behind Render / Cloudflare, `TRUST_PROXY` should be enabled appropriately for the trusted proxy hop configuration.

---

## 6. Environment Configuration

Added to `src/config/env.validation.ts` and `.env.example`:

- `RATE_LIMIT_ENABLED` (default `true`)
- `RATE_LIMIT_REDIS_REQUIRED` (default `false`)
- `AUTH_LOGIN_LIMIT` (default `5`), `AUTH_LOGIN_WINDOW_SECONDS` (default `60`)
- `AUTH_REGISTER_LIMIT` (default `5`), `AUTH_REGISTER_WINDOW_SECONDS` (default `60`)
- `AUTH_PASSWORD_RESET_LIMIT` (default `3`), `AUTH_PASSWORD_RESET_WINDOW_SECONDS` (default `60`)
- `EMAIL_RESEND_LIMIT` (default `3`), `EMAIL_RESEND_WINDOW_SECONDS` (default `60`)
- `INVITATION_LIMIT` (default `10`), `INVITATION_WINDOW_SECONDS` (default `60`)

---

## 7. Files Created / Modified

### Created
- `src/modules/rate-limit/rate-limit.decorator.ts`
- `src/modules/rate-limit/rate-limit.service.ts`
- `src/modules/rate-limit/rate-limit.guard.ts`
- `src/modules/rate-limit/rate-limit.module.ts`
- `test/security/02-rate-limiting-abuse.test.mjs`
- `docs/security/PHASE_3E_3_RATE_LIMITING_REPORT.md`

### Modified
- `src/config/env.validation.ts`
- `.env.example`
- `src/app.module.ts`
- `src/modules/auth/auth.controller.ts`
- `src/modules/tenants/tenants.controller.ts`
- `src/modules/tenants/invitations.controller.ts`

---

## 8. Verification Results

Executed against `D:\GitHub\whatsappapi\whatsapi_Backend`:

| Check | Result | Notes |
| :--- | :--- | :--- |
| `npx prisma validate` | Passed | Exit code `0` |
| `npx tsc --noEmit` | Passed | Exit code `0` |
| `npm run build` | Passed | `nest build` exit code `0` |
| Integration & Security Test Suite (`test/auth/*.test.mjs`, `test/database/*.test.mjs`, `test/email/*.test.mjs`, `test/security/*.test.mjs`, `test/tenants/*.test.mjs`) | **33 / 33 Passed** | `0` failed, `0` skipped, `0` cancelled |
| Fastify API Runtime Boot | Passed | `FASTIFY_API_OK fastify` |
| Worker Application Context Boot | Passed | `WORKER_CTX_OK` |
| Live Redis Distributed Multi-Instance Test | **NOT VERIFIED** | Local Redis (`127.0.0.1:6379`) was offline (`ECONNREFUSED`). Redis Lua script behavior was tested with an `ioredis` mock in `test/security/02-rate-limiting-abuse.test.mjs`, and HTTP `429` / `Retry-After` / IP-spoofing / per-user / per-tenant tests ran against the real HTTP Fastify pipeline in local emergency fallback mode. |
