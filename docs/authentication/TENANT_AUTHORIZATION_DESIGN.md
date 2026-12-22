# Multi-Tenant Authorization Design

Uses `User`, `Tenant`, and `TenantMembership` (`OWNER`, `ADMIN`, `MEMBER`).

---

## 1. Role Permission Matrix

| Action | `OWNER` | `ADMIN` | `MEMBER` |
| :--- | :---: | :---: | :---: |
| View tenant, instances, messages, usage | Yes | Yes | Yes |
| Send messages / manage instance QR | Yes | Yes | Yes |
| Create / delete WhatsApp instances | Yes | Yes | No |
| Manage API tokens & webhooks | Yes | Yes | No |
| View team members | Yes | Yes | Yes |
| Invite / add existing user to tenant | Yes | Yes | No |
| Change member roles (`ADMIN` ↔ `MEMBER`) | Yes | No | No |
| Promote to `OWNER` / demote `OWNER` | Yes | No | No |
| Remove members | Yes | Yes (`MEMBER` only) | No |
| Delete / suspend tenant | Yes | No | No |

### Last `OWNER` Protection
Inside `prisma.$transaction`, before demoting an `OWNER` or removing an `OWNER` membership:
- Count remaining `OWNER` memberships for `tenantId` (`count({ where: { tenantId, role: 'OWNER' } })`).
- If `count <= 1`, reject with `409 Conflict ("Tenant must retain at least one OWNER")`.

---

## 2. NestJS Guards & Decorators

1. **`@Public()` Decorator:** Marks routes like `/auth/register`, `/auth/login`, `/auth/refresh`, `/health*` as exempt from `JwtAuthGuard`.
2. **`JwtAuthGuard`:** Extracts `Authorization: Bearer <jwt>`, verifies signature & expiry, checks `User.isActive` and `deletedAt === null`, attaches `request.user = { userId, email }`.
3. **`TenantGuard`:**
   - Reads `tenantId` from `req.params.tenantId` (on `/tenants/:tenantId/*` routes) or `X-Tenant-Id` header.
   - Queries `TenantMembership` for `(tenantId, user.userId)` including `tenant`.
   - Rejects with `403 Forbidden` if no membership exists or `tenant.status !== 'ACTIVE'` or `tenant.deletedAt !== null`.
   - Attaches `request.tenant = { tenantId, role, planTier }`.
4. **`@Roles(...roles: TenantRole[])` + `RolesGuard`:** Checks `request.tenant.role` against allowed roles (`403 Forbidden` on mismatch).
5. **`@CurrentUser()` & `@CurrentTenant()` Decorators:** Parameter decorators extracting `request.user` and `request.tenant`.

---

## 3. Tenant Switching
Because a user can belong to multiple tenants (`GET /tenants`), switching workspaces in Next.js simply updates the active `tenantId` stored in client state and sent via `X-Tenant-Id` on subsequent API requests—every request is independently re-verified by `TenantGuard`.
