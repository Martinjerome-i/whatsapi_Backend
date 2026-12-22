# Phase 3E.4 — Multi-Tenant Isolation & Authorization Security Audit Report

**Date:** 2026-12-21  
**Project:** `D:\GitHub\whatsappapi\whatsapi_Backend`  
**Stack:** NestJS 11 + Fastify 5 + PostgreSQL 17.4 + Prisma 6.19.3

---

## 1. Tenant-Owned Database Model Inventory

Audited from `prisma/schema.prisma` (18 total models; 12 tenant-owned/tenant-scoped, 6 user-scoped or global):

| Model | Tenant Isolation Mechanism | Composite FK / Constraint |
| :--- | :--- | :--- |
| `Tenant` | Root tenant entity (`id`, `slug @unique`, `status`, `deletedAt`) | `@@index([status])` |
| `TenantMembership` | `tenantId` FK -> `Tenant(id)` (`onDelete: Cascade`) | `@@unique([tenantId, userId])`, `@@index([tenantId, role])` |
| `WhatsappInstance` | `tenantId` FK -> `Tenant(id)` (`onDelete: Cascade`) | `@@unique([tenantId, id])`, `@@index([tenantId, status])` |
| `ApiToken` | `tenantId` FK -> `Tenant(id)` + Composite FK `(tenantId, instanceId)` -> `WhatsappInstance(tenantId, id)` | `onDelete: Restrict` on instance |
| `Message` | `tenantId` FK -> `Tenant(id)` + Composite FK `(tenantId, instanceId)` -> `WhatsappInstance(tenantId, id)` | `@@unique([tenantId, id])`, `@@unique([instanceId, idempotencyKey])`, `@@unique([instanceId, direction, externalMessageId])` |
| `MessageStatusHistory` | `tenantId` FK -> `Tenant(id)` + Composite FK `(tenantId, messageId)` -> `Message(tenantId, id)` | `onDelete: Cascade` |
| `Webhook` | `tenantId` FK -> `Tenant(id)` + Composite FK `(tenantId, instanceId)` -> `WhatsappInstance(tenantId, id)` | `@@unique([tenantId, id])` |
| `WebhookDelivery` | `tenantId` FK -> `Tenant(id)` + Composite FK `(tenantId, webhookId)` -> `Webhook(tenantId, id)` | `@@unique([webhookId, idempotencyKey])` |
| `WhatsappAuthState` | Scoped via `instanceId` FK -> `WhatsappInstance(id)` (`onDelete: Cascade`) | `@@id([instanceId, keyType, keyId])` |
| `UsageRecord` | `tenantId` FK -> `Tenant(id)` + Composite FK `(tenantId, instanceId)` -> `WhatsappInstance(tenantId, id)` | `@@unique([instanceId, usageDate])` |
| `AuditLog` | Nullable `tenantId` FK -> `Tenant(id)` (`onDelete: Cascade`) for tenant events; `null` for global user/auth events | `@@index([tenantId, createdAt(sort: Desc)])` |
| `TenantInvitation` | `tenantId` FK -> `Tenant(id)` (`onDelete: Cascade`) | `@@index([tenantId, status])`, `tokenHash @unique` |

Non-tenant models: `User`, `AuthSession`, `EmailVerificationToken`, `PasswordResetToken`, `AppSetting`, `EmailOutbox`.

---

## 2. Tenant-Scoped API Endpoint Inventory

All routes pass through global `JwtAuthGuard` first (`APP_GUARD`), then `RateLimitGuard` (`APP_GUARD`), then route-level `@UseGuards(TenantGuard, RolesGuard)`.

| Endpoint | Guards | Allowed Roles | Tenant Source |
| :--- | :--- | :--- | :--- |
| `GET /tenants` | `JwtAuthGuard` | Authenticated user | Filtered by `userId` + `tenant.status = ACTIVE, deletedAt = null` |
| `POST /tenants` | `JwtAuthGuard` | Authenticated user | Creates new `Tenant` + `OWNER` membership |
| `GET /tenants/:tenantId` | `JwtAuthGuard`, `TenantGuard`, `RolesGuard` | `OWNER`, `ADMIN`, `MEMBER` | `:tenantId` (validated against `X-Tenant-Id` if sent) |
| `POST /tenants/:tenantId/switch` | `JwtAuthGuard`, `TenantGuard`, `RolesGuard` | `OWNER`, `ADMIN`, `MEMBER` | `:tenantId` |
| `PATCH /tenants/:tenantId` | `JwtAuthGuard`, `TenantGuard`, `RolesGuard` | `OWNER`, `ADMIN` | `:tenantId` |
| `GET /tenants/:tenantId/members` | `JwtAuthGuard`, `TenantGuard`, `RolesGuard` | `OWNER`, `ADMIN`, `MEMBER` | `:tenantId` |
| `POST /tenants/:tenantId/members` | `JwtAuthGuard`, `TenantGuard`, `RolesGuard` | `OWNER`, `ADMIN` | `:tenantId` |
| `PATCH /tenants/:tenantId/members/:membershipId` | `JwtAuthGuard`, `TenantGuard`, `RolesGuard` | `OWNER` | `:tenantId` |
| `DELETE /tenants/:tenantId/members/:membershipId` | `JwtAuthGuard`, `TenantGuard`, `RolesGuard` | `OWNER`, `ADMIN` (MEMBER only), `MEMBER` (self-leave only) | `:tenantId` |
| `POST /tenants/:tenantId/invitations` | `JwtAuthGuard`, `TenantGuard`, `RolesGuard` | `OWNER`, `ADMIN` | `:tenantId` |
| `GET /tenants/:tenantId/invitations` | `JwtAuthGuard`, `TenantGuard`, `RolesGuard` | `OWNER`, `ADMIN` | `:tenantId` |
| `POST /tenants/:tenantId/invitations/:invitationId/revoke` | `JwtAuthGuard`, `TenantGuard`, `RolesGuard` | `OWNER`, `ADMIN` | `:tenantId` |
| `GET /email/health` | `JwtAuthGuard`, `TenantGuard`, `RolesGuard` | `OWNER`, `ADMIN` | `X-Tenant-Id` header |
| `POST /invitations/accept` | `JwtAuthGuard` | Authenticated user (email must match invitation) | Invitation record (`tokenHash`) |

---

## 3. Findings & Remediation

### Finding 1 — HIGH: Cross-Tenant Rate-Limit Bucket Exhaustion (`RateLimitGuard`)
- **Issue:** `RateLimitGuard` (global `APP_GUARD`) runs before route-level `TenantGuard`. For `scope: 'tenant'` endpoints (`tenant_members`, `tenant_invitations`), `RateLimitGuard` previously keyed solely on `tenantId` extracted from `:tenantId` or `X-Tenant-Id`. Any authenticated user could spam `POST /tenants/<VictimTenantId>/invitations` (receiving `403` from `TenantGuard`) and exhaust the victim tenant's invitation rate-limit quota.
- **Fix (`src/modules/rate-limit/rate-limit.guard.ts`):** Scoped `policy.scope === 'tenant'` identifiers to `userId ? `${tenantId}:${userId}` : `${tenantId}:${ip}`` so non-members cannot exhaust another tenant's bucket.

### Finding 2 — MEDIUM: Duplicate `X-Tenant-Id` Header Array Bypass (`TenantGuard`)
- **Issue:** In `src/modules/tenants/guards/tenant.guard.ts`, `typeof rawHeader === 'string' ? rawHeader.trim() : undefined` evaluated to `undefined` when multiple `X-Tenant-Id` headers arrived as `string[]`, silently skipping the header-vs-route `:tenantId` mismatch check.
- **Fix (`src/modules/tenants/guards/tenant.guard.ts`):** Added `if (Array.isArray(rawHeader)) throw new BadRequestException('Multiple X-Tenant-Id headers are not allowed');`.

### Finding 3 — MEDIUM: Missing In-Transaction Active-Tenant Check & Lock in `updateTenant` and `addMember`
- **Issue:** `TenantsService.updateTenant` and `TenantsService.addMember` relied on `TenantGuard`'s pre-check without locking the `Tenant` row (`FOR UPDATE`) and re-verifying `deletedAt === null && status === 'ACTIVE'` inside the Prisma transaction.
- **Fix (`src/modules/tenants/tenants.service.ts`):** Added `SELECT id FROM "Tenant" WHERE id = ${tenantId}::uuid FOR UPDATE` and active-tenant verification (`deletedAt: null, status: 'ACTIVE'`) inside both `updateTenant` and `addMember` transactions.

---

## 4. Attack Scenarios Tested (`test/security/tenant-isolation/01-tenant-isolation-audit.test.mjs`)

1. **Cross-Tenant IDOR & Spoofing (`3E.4-1`):**
   - Owner B attempting `GET`, `POST /switch`, `PATCH`, `GET /members`, `POST /members`, `PATCH /members/:id`, `DELETE /members/:id`, `GET /invitations`, `POST /invitations/:id/revoke` on Tenant A -> all `403 Forbidden`.
   - Owner B supplying Tenant A's `membershipId` or `invitationId` on Tenant B's routes -> `404 Not Found`.
   - `GET /email/health` with spoofed `X-Tenant-Id` -> `403 Forbidden`.
   - Duplicate `X-Tenant-Id` header array -> `400 Bad Request`.
   - Body `tenantId` / `role` spoofing on `POST /tenants` -> `400 Bad Request` (`ValidationPipe` `forbidNonWhitelisted`).
   - Owner B spamming Tenant A's invitation endpoint -> does not exhaust Owner A's invitation quota in Tenant A.
2. **Role Escalation & Concurrent Last-OWNER Protection (`3E.4-2`):**
   - `MEMBER` blocked (`403`) on all `ADMIN`/`OWNER` endpoints including `GET /email/health`.
   - `ADMIN` blocked (`403`) from `PATCH /members/:id` (`OWNER`-only) and removing `OWNER`.
   - `OWNER` role assignment blocked (`400`) via `AddMemberDto` and `UpdateMemberRoleDto`.
   - Concurrent `PATCH` (demote) + `DELETE` (remove) on the last `OWNER` both return `409 Conflict` and preserve the `OWNER` membership.
3. **Tenant & User Lifecycle (`3E.4-3`):**
   - Revoked membership immediately returns `403` on stale JWT; re-adding restores access (`200`).
   - Suspended tenant (`SUSPENDED`) immediately returns `403` and disappears from `GET /tenants`.
   - Soft-deleted tenant (`deletedAt != null`) immediately returns `403`.
   - Disabled user (`isActive = false`) immediately returns `401` on stale JWT.
4. **PostgreSQL Composite FK & Nested Relation Isolation (`3E.4-4`):**
   - Cross-tenant `ApiToken` and `Webhook` referencing another tenant's `WhatsappInstance` rejected at PostgreSQL level (`P2003`).
   - Nested Prisma relation query (`tenant.findUnique({ where: { id: tenantA }, include: { instances: true } })`) returns zero instances from Tenant B.

---

## 5. Verification Results

Executed in `D:\GitHub\whatsappapi\whatsapi_Backend`:

| Check | Result | Notes |
| :--- | :--- | :--- |
| `npx prisma validate` | Passed | Exit code `0` |
| `npx tsc --noEmit` | Passed | Exit code `0` |
| `npm run build` | Passed | `nest build` exit code `0` |
| Full Integration & Security Test Suite (`test/auth/*.test.mjs`, `test/database/*.test.mjs`, `test/email/*.test.mjs`, `test/security/*.test.mjs`, `test/security/tenant-isolation/*.test.mjs`, `test/tenants/*.test.mjs`) | **37 / 37 Passed** | `0` failed, `0` skipped, `0` cancelled |
| Fastify API Runtime Boot | Passed | `FASTIFY_API_OK fastify` |
| Worker Application Context Boot | Passed | `WORKER_CTX_OK` |

---

## 6. Files Modified / Created

### Modified
- `src/modules/tenants/guards/tenant.guard.ts`
- `src/modules/rate-limit/rate-limit.guard.ts`
- `src/modules/tenants/tenants.service.ts`

### Created
- `test/security/tenant-isolation/01-tenant-isolation-audit.test.mjs`
- `docs/security/PHASE_3E_4_TENANT_ISOLATION_REPORT.md`

---

## 7. Remaining Risks / Notes

- `WhatsappInstance`, `ApiToken`, `Message`, `Webhook`, and `UsageRecord` controllers/services have not been implemented yet (planned for later phases); when implemented, every query and mutation must continue scoping by `tenant.tenantId` and rely on the verified PostgreSQL composite foreign keys.
- PostgreSQL Row-Level Security (RLS) is not enabled; tenant isolation is currently enforced via NestJS `TenantGuard` + `RolesGuard`, tenant-scoped Prisma queries, and PostgreSQL composite foreign keys.
