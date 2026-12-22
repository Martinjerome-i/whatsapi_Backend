# Authentication Open Decisions (For Phase 3B)

1. **Refresh Token Delivery Mode:**
   - **Recommended:** `HttpOnly; Secure` cookie on `/auth` + strict `Origin` check (protects against XSS token theft).
   - **Alternative:** JSON body `refreshToken` if mobile/CLI clients will use `/auth/login` directly.
2. **Inviting Unregistered Users (`POST /tenants/:tenantId/members`):**
   - Phase 3B supports adding **existing** registered users by email (`404` if not registered). Email-based invite tokens for unregistered users can be added in a later phase (`TenantInvite` table) if needed.
3. **Email Verification Enforcement:**
   - `User.emailVerifiedAt` exists in the schema. Confirm whether newly registered users can immediately create instances before verifying email (recommended for Phase 3B MVP until an SMTP/Resend mailer is configured).
4. **New Packages Required in Phase 3B (`whatsapi_Backend`):**
   - `argon2`, `@nestjs/jwt`, `@fastify/cookie`, `@fastify/helmet`, `@fastify/cors`, `@nestjs/throttler`.
