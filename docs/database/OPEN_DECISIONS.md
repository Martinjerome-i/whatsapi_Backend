# Open Decisions & Unresolved Risks (Finalized)

Before implementing `prisma/schema.prisma` in Phase 2B, confirm the following items:

## 1. Legacy Data Migration vs. Clean Start
- **Question:** Should we write an ETL script to import `xoftapi_cpanel_db.sql` sample data (`smartxoftapi` user, instance `7100468340`, 6 outbound logs, 19 incoming messages), or start with a clean PostgreSQL database?
- **Recommendation:** Start with a clean PostgreSQL database for SaaS launch; keep the ETL mapping in `MIGRATION_PLAN.md` if historical import is needed later.

## 2. Legacy Laravel Bcrypt (`$2y$`) Password Compatibility
- **Risk:** `xoftapi` uses Laravel's `$2y$12$...` bcrypt hashes, whereas Node.js `argon2` does not verify bcrypt.
- **Mitigation:** Only relevant if importing `xoftapi_cpanel_db.sql` users; otherwise all new users register with Argon2id.

## 3. PostgreSQL `citext` Extension vs. Application Lowercasing
- **Detail:** Using `@db.Citext` on `User.email` requires `CREATE EXTENSION IF NOT EXISTS citext;` in the initial Prisma migration. All major managed PostgreSQL providers (Render, Neon, Supabase, RDS) support `citext`, and we will also normalize emails to lowercase in the Auth service.

## 4. `Message` Table Growth & Future Partitioning
- **Risk:** High-volume tenants will grow `Message` and `MessageStatusHistory` rapidly.
- **Mitigation:** Compound index `(tenantId, instanceId, createdAt DESC)` supports fast cursor pagination now; add monthly range partitioning + retention archival before reaching 10M+ rows.

## 5. `env.validation.ts` Update Needed in Phase 2B
- Currently `DATABASE_URL` is `@IsOptional()` in `src/config/env.validation.ts`. In Phase 2B, require `DATABASE_URL`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, and `SESSION_ENCRYPTION_KEY` when `NODE_ENV !== 'test'`.
