# Backend API Route Inventory

**Project:** `D:\GitHub\whatsappapi\whatsapi_Backend`  
**Audit Date:** 2026-12-22  
**Global Guard Order:** `JwtAuthGuard` (first) -> `RateLimitGuard` (second), plus route-level `@UseGuards(TenantGuard, RolesGuard)`.  
**Global Validation:** `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })`.

---

## 1. Authentication Routes (`src/modules/auth/auth.controller.ts`)

| Method | Path | Auth | Tenant Scope | Rate-Limit Policy | Request DTO / Validation |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `POST` | `/auth/register` | `@Public()` | None (creates Tenant) | `auth_register` (`ip`, `AUTH_REGISTER_LIMIT`, default `5/60s`, sensitive) | `RegisterDto` |
| `POST` | `/auth/login` | `@Public()` | None | `auth_login` (`ip`, `AUTH_LOGIN_LIMIT`, default `5/60s`, sensitive) | `LoginDto` |
| `POST` | `/auth/refresh` | `@Public()` + Origin/Referer CSRF check + HttpOnly cookie | None | `auth_refresh` (`ip`, `20/60s`, sensitive) | `refreshToken` cookie |
| `POST` | `/auth/logout` | `@Public()` + Origin/Referer CSRF check | None | Global default (`60/60s`) | `refreshToken` cookie |
| `POST` | `/auth/logout-all` | `JwtAuthGuard` | None (user-scoped) | Global default (`60/60s`) | Bearer JWT |
| `GET` | `/auth/me` | `JwtAuthGuard` | None (user-scoped) | Global default (`60/60s`) | Bearer JWT |
| `POST` | `/auth/change-password` | `JwtAuthGuard` | None (user-scoped) | `auth_change_password` (`user`, `5/60s`, sensitive) | `ChangePasswordDto` |
| `GET` | `/auth/sessions` | `JwtAuthGuard` | None (user-scoped) | Global default (`60/60s`) | Bearer JWT |
| `DELETE` | `/auth/sessions/:sessionId` | `JwtAuthGuard` | None (user-scoped) | Global default (`60/60s`) | `ParseUUIDPipe` on `:sessionId` |
| `POST` | `/auth/verify-email` | `@Public()` | None | `email_verify` (`ip`, `10/60s`, sensitive) | `VerifyEmailDto` |
| `POST` | `/auth/resend-verification` | `JwtAuthGuard` | None (user-scoped) | `email_resend` (`user`, `EMAIL_RESEND_LIMIT`, default `3/60s`, sensitive) | Bearer JWT |
| `POST` | `/auth/forgot-password` | `@Public()` | None | `auth_forgot_password` (`ip`, `AUTH_PASSWORD_RESET_LIMIT`, default `3/60s`, sensitive) | `ForgotPasswordDto` |
| `POST` | `/auth/reset-password` | `@Public()` | None | `auth_reset_password` (`ip`, `AUTH_PASSWORD_RESET_LIMIT`, default `3/60s`, sensitive) | `ResetPasswordDto` |

---

## 2. User Routes (`src/modules/users/users.controller.ts`)

| Method | Path | Auth | Tenant Scope | Rate-Limit Policy | Request DTO / Validation |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `GET` | `/users/me` | `JwtAuthGuard` | None (user-scoped) | Global default (`60/60s`) | Bearer JWT |
| `PATCH` | `/users/me` | `JwtAuthGuard` | None (user-scoped) | Global default (`60/60s`) | `UpdateProfileDto` |

---

## 3. Tenant & Invitation Routes (`src/modules/tenants/tenants.controller.ts`, `invitations.controller.ts`)

| Method | Path | Auth | Tenant Scope | Required Role | Rate-Limit Policy |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `POST` | `/tenants` | `JwtAuthGuard` | Creates new Tenant | Authenticated user | `tenant_create` (`user`, `10/60s`) |
| `GET` | `/tenants` | `JwtAuthGuard` | Lists user's active memberships | Authenticated user | Global default (`60/60s`) |
| `GET` | `/tenants/:tenantId` | `JwtAuthGuard` + `TenantGuard` + `RolesGuard` | `:tenantId` | `OWNER`, `ADMIN`, `MEMBER` | Global default (`60/60s`) |
| `POST` | `/tenants/:tenantId/switch` | `JwtAuthGuard` + `TenantGuard` + `RolesGuard` | `:tenantId` | `OWNER`, `ADMIN`, `MEMBER` | Global default (`60/60s`) |
| `PATCH` | `/tenants/:tenantId` | `JwtAuthGuard` + `TenantGuard` + `RolesGuard` | `:tenantId` | `OWNER`, `ADMIN` | Global default (`60/60s`) |
| `GET` | `/tenants/:tenantId/members` | `JwtAuthGuard` + `TenantGuard` + `RolesGuard` | `:tenantId` | `OWNER`, `ADMIN`, `MEMBER` | Global default (`60/60s`) |
| `POST` | `/tenants/:tenantId/members` | `JwtAuthGuard` + `TenantGuard` + `RolesGuard` | `:tenantId` | `OWNER`, `ADMIN` | `tenant_members` (`tenant` + actor, `20/60s`) |
| `PATCH` | `/tenants/:tenantId/members/:membershipId` | `JwtAuthGuard` + `TenantGuard` + `RolesGuard` | `:tenantId` | `OWNER` | `tenant_members` (`tenant` + actor, `20/60s`) |
| `DELETE` | `/tenants/:tenantId/members/:membershipId` | `JwtAuthGuard` + `TenantGuard` + `RolesGuard` | `:tenantId` | `OWNER`, `ADMIN` (`MEMBER` targets only), `MEMBER` (self-leave only) | `tenant_members` (`tenant` + actor, `20/60s`) |
| `POST` | `/tenants/:tenantId/invitations` | `JwtAuthGuard` + `TenantGuard` + `RolesGuard` | `:tenantId` | `OWNER`, `ADMIN` | `tenant_invitations` (`tenant` + actor, `INVITATION_LIMIT`, default `10/60s`, sensitive) |
| `GET` | `/tenants/:tenantId/invitations` | `JwtAuthGuard` + `TenantGuard` + `RolesGuard` | `:tenantId` | `OWNER`, `ADMIN` | Global default (`60/60s`) |
| `POST` | `/tenants/:tenantId/invitations/:invitationId/revoke` | `JwtAuthGuard` + `TenantGuard` + `RolesGuard` | `:tenantId` | `OWNER`, `ADMIN` | Global default (`60/60s`) |
| `POST` | `/invitations/accept` | `JwtAuthGuard` | Target tenant via `tokenHash` | Authenticated user (email must match invitation) | `invitation_accept` (`user`, `10/60s`, sensitive) |

---

## 4. Email Health, System Health & Diagnostics Routes (`email.controller.ts`, `health.controller.ts`, `diagnostics.controller.ts`)

| Method | Path | Auth | Tenant Scope | Required Role | Rate-Limit Policy |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `GET` | `/email/health` | `JwtAuthGuard` + `TenantGuard` + `RolesGuard` | `X-Tenant-Id` header | `OWNER`, `ADMIN` | Global default (`60/60s`) |
| `GET` | `/health/live` | `@Public()` | None | Public | `@SkipRateLimit()` |
| `GET` | `/health/ready` | `@Public()` | None | Public | `@SkipRateLimit()` |
| `GET` | `/health` | `@Public()` | None | Public | `@SkipRateLimit()` |
| `GET` | `/diagnostics/metrics` | `JwtAuthGuard` + `TenantGuard` + `RolesGuard` | `X-Tenant-Id` header | `OWNER`, `ADMIN` | Global default (`60/60s`) |
| `GET` | `/diagnostics/email/dead-letters` | `JwtAuthGuard` + `TenantGuard` + `RolesGuard` | `X-Tenant-Id` header | `OWNER`, `ADMIN` | Global default (`60/60s`) |
| `POST` | `/diagnostics/email/dead-letters/:outboxId/requeue` | `JwtAuthGuard` + `TenantGuard` + `RolesGuard` | `X-Tenant-Id` header | `OWNER`, `ADMIN` | Global default (`60/60s`) |
