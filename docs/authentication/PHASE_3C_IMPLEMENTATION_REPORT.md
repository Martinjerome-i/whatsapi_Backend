# PHASE 3C — Refresh Token Rotation, Tenant Authorization & Tenant Management Report

## 1. Refresh-Token Rotation & Reuse Detection
Implemented in [auth.service.ts](file:///d:/GitHub/whatsappapi/whatsapi_Backend/src/modules/auth/auth.service.ts) and [auth.controller.ts](file:///d:/GitHub/whatsappapi/whatsapi_Backend/src/modules/auth/auth.controller.ts):
- **Atomic Rotation:** `POST /auth/refresh` hashes the `HttpOnly` `refreshToken` cookie (SHA-256) and inside `prisma.$transaction` claims the session via conditional `updateMany({ where: { id, revokedAt: null, expiresAt: { gt: now } }, data: { revokedAt: now } })`. Only one concurrent request can get `count === 1`. It then creates a replacement `AuthSession` in the same `tokenFamilyId`, links `replacedBySessionId`, issues a new 15-minute `HS256` JWT, and sets the rotated `HttpOnly` cookie.
- **Reuse Detection:** If an already-revoked `AuthSession` is presented, all active sessions sharing `tokenFamilyId` are revoked atomically (without affecting unrelated token families for the same user), `auth.refresh_reuse_detected` + `auth.token_family_revoked` are recorded in `AuditLog`, the cookie is cleared, and `401 Unauthorized` is returned.

---

## 2. Tenant Authorization Architecture (`src/modules/tenants/`)
- **Guard Execution Order:** Global `ThrottlerGuard` → Global `JwtAuthGuard` → Route `TenantGuard` → Route `RolesGuard`.
- **`TenantGuard` ([tenant.guard.ts](file:///d:/GitHub/whatsappapi/whatsapi_Backend/src/modules/tenants/guards/tenant.guard.ts)):** Reads `:tenantId` param and/or `X-Tenant-Id` header (rejects mismatch with `400`, missing/invalid UUID with `400`), queries `TenantMembership` for `(tenantId, userId)` with `tenant.deletedAt === null && tenant.status === 'ACTIVE'` (rejects unauthorized/inactive with `403`), and attaches `request.tenant`.
- **`RolesGuard` & Decorators:** `@Roles(...roles)` + `RolesGuard` + `@CurrentTenant()`.

---

## 3. Tenant Management APIs & Role Matrix
Implemented in [tenants.controller.ts](file:///d:/GitHub/whatsappapi/whatsapi_Backend/src/modules/tenants/tenants.controller.ts) and [tenants.service.ts](file:///d:/GitHub/whatsappapi/whatsapi_Backend/src/modules/tenants/tenants.service.ts):
- `GET /tenants` — Authenticated user's active tenants & roles.
- `GET /tenants/:tenantId` — `OWNER`, `ADMIN`, `MEMBER`.
- `PATCH /tenants/:tenantId` — `OWNER`, `ADMIN` (updates `name`/`slug`, `409` on duplicate slug, logs `tenant.updated`).
- `GET /tenants/:tenantId/members` — `OWNER`, `ADMIN`, `MEMBER` (safe user projection, no `passwordHash`).
- `POST /tenants/:tenantId/members` — `OWNER`, `ADMIN` (adds existing registered user as `ADMIN` or `MEMBER`, `404` if missing, `409` if duplicate, logs `tenant.member_added`).
- `PATCH /tenants/:tenantId/members/:membershipId` — `OWNER` only (`ADMIN` or `MEMBER` target role; cannot demote last `OWNER`, locked via `SELECT ... FOR UPDATE` on `Tenant` inside `$transaction`, logs `tenant.member_role_changed`).
- `DELETE /tenants/:tenantId/members/:membershipId` — `ADMIN` can remove `MEMBER`; `OWNER` can remove `MEMBER`/`ADMIN`; self-leave allowed; last `OWNER` protected (`409`) with `FOR UPDATE` lock; logs `tenant.member_removed`.

---

## 4. Known Limitations
- `POST /tenants/:tenantId/members` requires the invited user to already be registered (public email invitations/SMTP deferred).
- `POST /tenants` (creating additional workspaces after registration) is deferred or handled via registration bootstrap (`POST /auth/register`).
