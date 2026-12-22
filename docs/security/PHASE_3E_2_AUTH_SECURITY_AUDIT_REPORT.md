# PHASE 3E.2 — Authentication & Account Security Audit and Remediation Report

## 1. Executive Summary
Completed a full code-level security audit and remediation across `src/modules/auth/`, `src/modules/tenants/`, `src/modules/users/`, `src/modules/email/`, `src/modules/redis/`, `src/config/`, `src/app.setup.ts`, `src/main.ts`, `src/worker.ts`, and `prisma/schema.prisma`.

All **HIGH** and **MEDIUM** findings discovered during the audit were remediated and covered by automated regression tests.

---

## 2. Findings, Severity & Remediation

| ID | Severity | Location | Finding & Remediation |
| :--- | :--- | :--- | :--- |
| **SEC-01** | **HIGH** | `src/modules/auth/auth.controller.ts` | **Missing Origin/Referer enforcement when `Origin` omitted:** `assertValidOrigin()` previously returned early when `Origin` was absent. **Fix:** Added `Referer` origin validation fallback and enforced `Origin`/`Referer` presence in `production` whenever a `refreshToken` cookie is sent. |
| **SEC-02** | **HIGH** | `src/modules/auth/guards/jwt-auth.guard.ts` | **Unvalidated UUID claims in `JwtAuthGuard`:** Non-UUID `sub`/`sid` claims caused PostgreSQL `22P02` (`500`) instead of `401`. **Fix:** Added `UUID_REGEX` validation before querying `AuthSession`. |
| **SEC-03** | **HIGH** | `src/modules/tenants/tenants.service.ts` | **TOCTOU race in `createInvitation`:** `existingMember` check ran outside `$transaction`. **Fix:** Moved check inside `$transaction` with `SELECT ... FOR UPDATE` on `Tenant`. |
| **SEC-04** | **MEDIUM** | `src/common/filters/all-exceptions.filter.ts`, `src/app.setup.ts` | **No global exception filter:** Unhandled Prisma/runtime errors lacked a unified sanitized `500` response envelope. **Fix:** Added `AllExceptionsFilter` stripping internal details/stack traces. |
| **SEC-05** | **MEDIUM** | `src/modules/auth/auth.service.ts` | **Same-password reuse on `changePassword`:** Allowed setting `newPassword === currentPassword`. **Fix:** Rejected with `400 Bad Request`. |
| **SEC-06** | **MEDIUM** | `src/modules/email/email.service.ts` | **Header newline sanitization:** `SMTP_FROM_NAME` was interpolated without stripping `\r\n"`. **Fix:** Sanitized `fromName` before passing to Nodemailer. |
| **SEC-07** | **LOW / INFO** | `src/modules/auth/auth.service.ts` | **Simultaneous refresh race vs. strict reuse detection:** If two parallel client requests race by >1ms (one commits before the other reads), strict OAuth2 reuse detection revokes the token family; frontend should use a single-flight refresh mutex. |

---

## 3. Verified Security Controls
- **JWT:** `HS256` allowlist, signature, `iss`, `aud`, `exp`, UUID claim validation, active `AuthSession`, active non-deleted `User`.
- **Refresh Tokens:** 48-byte CSPRNG, SHA-256 hash-only storage, atomic conditional `updateMany` rotation, `tokenFamilyId` reuse detection, unrelated family isolation, `HttpOnly` + `Path=/auth` + `SameSite` + `Secure` (forced in `production`).
- **Passwords:** Argon2id (`64 MiB`, `t=3`, `p=4`), dummy hash verification on unknown email, generic `401` login, generic `200` forgot-password, single-use hashed reset/verification tokens, session revocation on reset/change.
- **Tenant Isolation:** `JwtAuthGuard` → `TenantGuard` (DB membership check on every request, header/param mismatch `400`, suspended/non-member `403`) → `RolesGuard`, plus `FOR UPDATE` locking on last-`OWNER` operations.

---

## 4. Remaining Risks
- **Live Redis & Live SMTP:** Local Redis (`127.0.0.1:6379`) and external SMTP credentials are not configured in this dev environment; verified via real PostgreSQL + local TCP SMTP server + deterministic BullMQ mocks.
- **In-memory Throttler Storage:** `@nestjs/throttler` uses in-memory storage per API instance; switch to a Redis-backed `ThrottlerStorage` before horizontally scaling multiple API replicas.
