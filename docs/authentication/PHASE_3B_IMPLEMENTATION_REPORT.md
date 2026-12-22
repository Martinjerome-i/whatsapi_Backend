# PHASE 3B — Backend Authentication Foundation Implementation Report

## 1. Installed Dependencies (`whatsapi_Backend/package.json`)
- `argon2`: `^0.45.3`
- `@nestjs/jwt`: `^12.0.5`
- `@fastify/cookie`: `^11.1.6`
- `@fastify/helmet`: `^13.2.1`
- `@fastify/cors`: `^11.4.3`
- `@nestjs/throttler`: `^6.8.0`

---

## 2. Implemented Architecture & Modules
- **Prisma (`src/prisma/`):** Global `PrismaModule` & `PrismaService` (`OnModuleInit`/`OnModuleDestroy`).
- **Bootstrap (`src/app.setup.ts`, `src/main.ts`, `src/worker.ts`):**
  - Fastify 5 registers `@fastify/helmet`, `@fastify/cookie`, and strict `@fastify/cors` (`credentials: true`, explicit origin allowlist).
  - Global `ValidationPipe` (`whitelist: true`, `forbidNonWhitelisted: true`, `transform: true`).
  - Global `ThrottlerGuard` (`60 req / 60s`, tightened to `5 req / 60s` on `/auth/register` and `/auth/login`) and `JwtAuthGuard` (with `@Public()` opt-out).
  - `src/worker.ts` remains cleanly separated without HTTP plugin registration.
- **Auth Module (`src/modules/auth/`):**
  - `PasswordService`: Argon2id (`64 MiB`, `t=3`, `p=4`) + dummy hash verification on unknown email.
  - `AuthService` & `AuthController`: `POST /auth/register`, `POST /auth/login`, `POST /auth/refresh`, `POST /auth/logout`, `POST /auth/logout-all`, `GET /auth/me`.
  - **JWT:** 15-minute `HS256` access token (`sub`, `sid`, `iss`, `aud`).
  - **Refresh Cookie:** 7-day 48-byte CSPRNG opaque token stored only as SHA-256 hash in `AuthSession.refreshTokenHash`, sent via `HttpOnly` cookie (`Path=/auth`).

---

## 3. Known Limitations & Deferred Scope
- **Refresh Token Rotation & Reuse Detection:** Deferred to Phase 3C (atomic rotation + concurrent refresh tests). `tokenFamilyId` and `replacedBySessionId` are already populated/compatible on `AuthSession`.
- **Tenant Management & Guards (`TenantGuard`, `RolesGuard`, `/tenants/*`):** Deferred to Phase 3C.
- **Email Verification:** `User.emailVerifiedAt` remains `null` until SMTP/mailer is integrated.
