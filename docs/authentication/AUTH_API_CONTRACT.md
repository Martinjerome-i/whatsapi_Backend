# Authentication & Tenant API Contract

All routes use JSON request/response bodies and Fastify `ValidationPipe` (`whitelist: true`, `transform: true`).

---

## 1. Authentication Endpoints

| Method & Path | Auth | Request DTO | Success Response | Error Codes |
| :--- | :--- | :--- | :--- | :--- |
| `POST /auth/register` | Public (Rate-limited) | `{ email, password, fullName, workspaceName? }` | `201`: `{ user, tenant, accessToken }` + `Set-Cookie: refreshToken` | `400`, `409` (email exists) |
| `POST /auth/login` | Public (Rate-limited) | `{ email, password }` | `200`: `{ user, tenants, accessToken }` + `Set-Cookie: refreshToken` | `400`, `401` |
| `POST /auth/refresh` | Cookie `refreshToken` (or body fallback if configured) | Cookie `refreshToken` | `200`: `{ accessToken }` + rotated `Set-Cookie: refreshToken` | `401` |
| `POST /auth/logout` | Cookie `refreshToken` | Cookie `refreshToken` | `200`: `{ success: true }` + clears cookie | `200` (idempotent) |
| `POST /auth/logout-all` | `JwtAuthGuard` | None | `200`: `{ revokedCount }` + clears cookie | `401` |
| `GET /auth/me` | `JwtAuthGuard` | None | `200`: `{ user: { id, email, fullName, emailVerifiedAt }, tenants: [{ id, name, slug, role, planTier }] }` | `401` |

---

## 2. Tenant & Membership Endpoints

| Method & Path | Guards & Roles | Request DTO | Success Response | Error Codes |
| :--- | :--- | :--- | :--- | :--- |
| `POST /tenants` | `JwtAuthGuard` | `{ name, slug? }` | `201`: `{ tenant, membership: { role: 'OWNER' } }` | `400`, `409` (slug taken) |
| `GET /tenants` | `JwtAuthGuard` | None | `200`: `{ tenants: [...] }` | `401` |
| `POST /tenants/:tenantId/members` | `JwtAuthGuard`, `TenantGuard`, `Roles(OWNER, ADMIN)` | `{ email, role: 'ADMIN' \| 'MEMBER' }` | `201`: `{ membership }` | `403`, `404` (user not found), `409` (already member) |
| `GET /tenants/:tenantId/members` | `JwtAuthGuard`, `TenantGuard` | None | `200`: `{ members: [{ id, userId, email, fullName, role, createdAt }] }` | `403` |
| `PATCH /tenants/:tenantId/members/:membershipId` | `JwtAuthGuard`, `TenantGuard`, `Roles(OWNER)` | `{ role: 'OWNER' \| 'ADMIN' \| 'MEMBER' }` | `200`: `{ membership }` | `403`, `404`, `409` (last OWNER) |
| `DELETE /tenants/:tenantId/members/:membershipId` | `JwtAuthGuard`, `TenantGuard`, `Roles(OWNER, ADMIN)` | None | `200`: `{ success: true }` | `403` (ADMIN cannot remove OWNER/ADMIN), `404`, `409` (last OWNER) |
