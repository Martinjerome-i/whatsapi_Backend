# Authentication API Usage (Phase 3B)

All endpoints are served by the Fastify API (`src/main.ts`) with global `ValidationPipe` (`whitelist: true`, `forbidNonWhitelisted: true`, `transform: true`).

## Endpoints

### 1. `POST /auth/register` (Public, Rate-limited: 5 req / 60s)
Creates `User` (Argon2id), default `Tenant` (`FREE`, `ACTIVE`), `TenantMembership` (`OWNER`), `AuthSession`, and `AuditLog` in a single Prisma transaction.
- **Body:** `{ "email": "user@example.com", "password": "StrongPassword!123", "fullName": "Jane Doe", "workspaceName": "Acme" }`
- **Response (`201`):** `{ "user": { id, email, fullName, emailVerifiedAt, isActive, lastLoginAt, createdAt }, "tenant": { id, name, slug, planTier, status, role }, "accessToken": "<jwt>" }`
- **Cookie:** Sets `refreshToken` (`HttpOnly`, `Path=/auth`, `SameSite=Lax`, `Secure` in production, 7-day `maxAge`).

### 2. `POST /auth/login` (Public, Rate-limited: 5 req / 60s)
- **Body:** `{ "email": "user@example.com", "password": "StrongPassword!123" }`
- **Response (`200`):** `{ "user": {...}, "tenants": [...], "accessToken": "<jwt>" }` + `Set-Cookie: refreshToken`.
- **Errors:** Generic `401 Invalid email or password` for unknown email, wrong password, or inactive account.

### 3. `POST /auth/refresh` (Public + Origin Check)
Reads `refreshToken` from `HttpOnly` cookie, validates `Origin` against allowed CORS origins, verifies SHA-256 hash against `AuthSession` (`revokedAt IS NULL`, `expiresAt > now()`), and returns `{ "accessToken": "<jwt>" }`.

### 4. `POST /auth/logout` (Public + Origin Check)
Revokes the `AuthSession` matching the `refreshToken` cookie and clears the cookie (`200 { "success": true }`).

### 5. `POST /auth/logout-all` (Protected: `Authorization: Bearer <jwt>`)
Revokes all active `AuthSession` rows for the authenticated user, writes `AuditLog`, and clears the `refreshToken` cookie (`200 { "revokedCount": N }`).

### 6. `GET /auth/me` (Protected: `Authorization: Bearer <jwt>`)
Returns `{ "user": {...}, "tenants": [...] }`.
