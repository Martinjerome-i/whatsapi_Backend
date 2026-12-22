# Authentication Architecture — `whatsapi_Backend`

## 1. Overview
The authentication subsystem uses **stateless JWT Access Tokens** paired with **stateful, rotating Refresh Tokens** persisted in PostgreSQL (`AuthSession`), built on **NestJS 11 + Fastify 5**.

- **Password Hashing:** `argon2` (**Argon2id**, memoryCost: `65536` KiB, timeCost: `3`, parallelism: `4`).
- **Access Token:** Short-lived JWT (`HS256` or `EdDSA`, **15 minutes** TTL) signed with `JWT_ACCESS_SECRET`, carried in `Authorization: Bearer <token>`.
- **Refresh Token:** Cryptographically random 48-byte opaque token (`crypto.randomBytes(48).toString('base64url')`), **never stored in plaintext**. Stored as `SHA-256(refreshToken)` in `AuthSession.refreshTokenHash` with **7 days** (or 30 days) TTL.

---

## 2. Core Flows

```mermaid
sequenceDiagram
    participant C as Next.js Client
    participant A as NestJS Fastify API
    participant DB as PostgreSQL (Prisma)

    C->>A: POST /auth/register (email, password, fullName, workspaceName)
    A->>A: Normalize email lowercase + Argon2id hash
    A->>DB: $transaction: Create User + Tenant + TenantMembership(OWNER) + AuthSession + AuditLog
    A-->>C: 201 { user, tenant, accessToken } + Set-Cookie: refreshToken (HttpOnly)
```

### 2.1 Registration (`POST /auth/register`)
1. Validate DTO (`email`, `password` min 10 chars with complexity rules, `fullName`, optional `workspaceName`).
2. Normalize `email = email.trim().toLowerCase()`.
3. Hash password with Argon2id.
4. Inside `prisma.$transaction`:
   - Create `User` (handle `P2002` on `email` → `409 Conflict`).
   - Create default `Tenant` (unique slug generated from `workspaceName` or `fullName` + random suffix) with `planTier: FREE`, `status: ACTIVE`.
   - Create `TenantMembership` with `role: OWNER`.
   - Create initial `AuthSession` (`tokenFamilyId = randomUUID()`).
   - Write `AuditLog` (`user.registered`, `tenant.created`).

### 2.2 Login (`POST /auth/login`)
1. Normalize `email` lowercase; lookup `User` where `deletedAt IS NULL`.
2. **Constant-time / Enumeration Prevention:** Always run `argon2.verify` (against a dummy hash if user is not found) and return generic `401 Unauthorized ("Invalid email or password")` for unknown email, wrong password, or inactive user (`isActive === false`).
3. Update `User.lastLoginAt`, create `AuthSession` with a new `tokenFamilyId`, write `AuditLog` (`auth.login`).

### 2.3 Logout & Logout All
- **`POST /auth/logout`:** Hashes presented refresh token, sets `revokedAt = now()` on that `AuthSession`, clears refresh cookie, writes `AuditLog`.
- **`POST /auth/logout-all`:** Requires valid JWT (`JwtAuthGuard`), revokes all active `AuthSession` rows for `userId` (`revokedAt IS NULL`), clears cookie, writes `AuditLog`.
