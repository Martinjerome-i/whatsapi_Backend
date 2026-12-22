# AuthSession Lifecycle & Refresh Token Rotation

Uses the existing `AuthSession` model (`id`, `userId`, `tokenFamilyId`, `refreshTokenHash`, `replacedBySessionId`, `userAgent`, `ipAddress`, `expiresAt`, `revokedAt`, `createdAt`).

---

## 1. Rotation & Reuse Detection Flow

```mermaid
flowchart TD
    A["POST /auth/refresh"] --> B["Hash refreshToken -> SHA-256"]
    B --> C["Lookup AuthSession by refreshTokenHash"]
    C -->|Not Found or Expired| D["401 Unauthorized"]
    C -->|revokedAt != null| E["REUSE DETECTED!"]
    E --> F["Revoke ALL sessions in tokenFamilyId + AuditLog"]
    F --> D
    C -->|revokedAt == null| G["$transaction: Atomic UPDATE WHERE id AND revokedAt IS NULL"]
    G -->|count == 0 (Race Lost)| H["409 / 401 Concurrent Refresh"]
    G -->|count == 1| I["Create new AuthSession (same tokenFamilyId) + link replacedBySessionId"]
    I --> J["Return new accessToken + Set-Cookie new refreshToken"]
```

---

## 2. Concurrency & Race Condition Handling
When a Next.js client fires multiple parallel requests with an expired access token:
1. **Frontend Mitigation:** Use a single-flight refresh mutex (`refreshPromise` singleton) in the API client so only one `/auth/refresh` request is in flight per tab.
2. **Backend Atomic Guard:** Inside `prisma.$transaction`, execute `updateMany({ where: { id: session.id, revokedAt: null }, data: { revokedAt: now } })`. Only one concurrent caller can get `count === 1`.
3. **Reuse Detection:** If a session with `revokedAt !== null` is presented, the backend revokes all sessions sharing `session.tokenFamilyId` (`updateMany({ where: { tokenFamilyId: session.tokenFamilyId, revokedAt: null }, data: { revokedAt: now } })`) and logs `auth.refresh_reuse_detected` in `AuditLog`.
4. **Expiry Cleanup:** Expired sessions (`expiresAt < now()`) are rejected immediately and can be pruned periodically.
