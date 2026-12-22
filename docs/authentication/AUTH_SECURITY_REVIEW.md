# Authentication & Authorization Security Review

1. **Password Storage:** Argon2id (`argon2` npm package) with 64 MiB memory, 3 iterations, 4 lanes; minimum password length 10 chars. `passwordHash` is stripped from all response DTOs (`@Exclude()` / explicit `select`).
2. **JWT Signing & Lifetimes:**
   - Access Token: `HS256` signed with `JWT_ACCESS_SECRET` (min 32 bytes random), **15m** expiry.
   - Refresh Token: 48-byte CSPRNG opaque token, **7d** expiry, stored only as `SHA-256` hash in `AuthSession`.
3. **Replay & Brute-Force Protection:**
   - Refresh token rotation with `tokenFamilyId` reuse detection revokes the entire session family on replay.
   - Rate limiting via `@fastify/rate-limit` / `@nestjs/throttler`: strict limits on `POST /auth/login` (e.g., 5/min per IP+email) and `POST /auth/register` (5/min per IP).
4. **Account Enumeration Prevention:**
   - `POST /auth/login` always executes `argon2.verify` (using a dummy hash when email is unknown) and returns identical `401 Invalid email or password`.
5. **Cookie & CSRF Strategy (Vercel + Render):**
   - Set `refreshToken` in `HttpOnly`, `Secure` (in production), `Path=/auth` cookie.
   - Use `SameSite=Lax` when frontend and API share a parent domain (e.g., `app.domain.com` and `api.domain.com` behind Cloudflare), or `SameSite=None; Secure` if cross-site domains are used.
   - Enforce strict CORS origin allowlist (`FRONTEND_URL`) with `credentials: true`, and validate `Origin` header on `/auth/refresh` and `/auth/logout` for CSRF defense.
6. **Required Environment Variables (`env.validation.ts`):**
   - Require `JWT_ACCESS_SECRET` (min 32 chars) and `JWT_REFRESH_SECRET` (min 32 chars) when `NODE_ENV !== 'test'`.
