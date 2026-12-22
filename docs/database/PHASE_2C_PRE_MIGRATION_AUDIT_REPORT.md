# PHASE 2C — PostgreSQL Pre-Migration Audit Report

## 1. Executive Summary
Performed a read-only pre-migration audit of [prisma/schema.prisma](file:///d:/GitHub/whatsappapi/whatsapi_Backend/prisma/schema.prisma) against all nine finalized architecture documents in `docs/database/`.

- **Schema Status:** All **14 models** and **10 enums** are implemented cleanly, all **6 composite foreign keys** are present, and `prisma format --check`, `prisma validate`, and `npm run build` pass.
- **Blockers:** **0 BLOCKER** issues.
- **Recommendation:** **SAFE TO BEGIN** Phase 2C migration implementation once the **owner decisions** (Section 10) are confirmed and the **MEDIUM/LOW** findings below are addressed (either in the initial migration or during Phase 2C).

---

## 2. Exact Model & Enum Counts
Verified directly from `prisma/schema.prisma`:
- **Models (14):** `User`, `Tenant`, `TenantMembership`, `AuthSession`, `WhatsappInstance`, `ApiToken`, `Message`, `MessageStatusHistory`, `Webhook`, `WebhookDelivery`, `WhatsappAuthState`, `UsageRecord`, `AuditLog`, `AppSetting`.
- **Enums (10):** `TenantPlanTier`, `TenantStatus`, `TenantRole`, `InstanceStatus`, `MessageDirection`, `MessageType`, `MessageStatus`, `WebhookEvent`, `WebhookDeliveryStatus`, `AuditActorType`.
- **Previous Report Discrepancy:** The Phase 2B response header stated `(11 Enums)` while listing 10 enum names. The actual schema and `PRISMA_MODEL_DESIGN.md` both define **10 enums**.

---

## 3. Model-by-Model Field & Relationship Verification
All 14 models match `PRISMA_MODEL_DESIGN.md`:
- **User & Tenant (`User`, `Tenant`, `TenantMembership`, `AuthSession`):** `@db.Uuid` PKs, `@db.Citext` on `User.email`, `TenantRole` (`OWNER`, `ADMIN`, `MEMBER`), `AuthSession` with `tokenFamilyId`, `refreshTokenHash`, `replacedBySessionId`, `revokedAt`.
- **WhatsApp (`WhatsappInstance`):** `instanceCode` (`VarChar(20)` unique), 6-state `InstanceStatus` enum, `dailyLimit` (200), `minDelaySec` (5), `maxDelaySec` (15), `@@unique([tenantId, id])`.
- **API Access (`ApiToken`):** `tokenPrefix` (`VarChar(16)`), `tokenHash` (`VarChar(64)` unique), `scopes[]`, `lastUsedAt`, `expiresAt`, `revokedAt`. No `tokenEncrypted` or plaintext token field.
- **Messaging (`Message`, `MessageStatusHistory`):** `OUTBOUND` | `INBOUND`, 7 `MessageStatus` values, `mediaKey` (R2), `idempotencyKey`, `externalMessageId`, `MessageStatusHistory` with `previousStatus`, `newStatus`, `source`, `occurredAt`.
- **Webhooks (`Webhook`, `WebhookDelivery`):** `secretEncrypted`, `WebhookEvent[]`, `WebhookDelivery` with `idempotencyKey`, `payload` (`Json`), `httpStatus`, `attemptCount`, `nextRetryAt`.
- **Auth State (`WhatsappAuthState`):** Composite PK `(instanceId, keyType, keyId)`, `dataEncrypted`, `keyVersion`, `updatedAt`.
- **Usage & Audit (`UsageRecord`, `AuditLog`, `AppSetting`):** `UsageRecord` (`usageDate` `@db.Date`, `mediaBytes` `BigInt`), `AuditLog` (`actorType`, `action`, `entityType`, `entityId`, `metadata`), `AppSetting` (`key` PK, `value`).

---

## 4. Composite Foreign Key Verification Table

| Child Model | Composite FK Fields | Parent Model & Target | Referential Action | Nullable Child? | Verified |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `ApiToken` | `(tenantId, instanceId)` | `WhatsappInstance(tenantId, id)` | `Restrict` | Yes (`instanceId?`) | Yes |
| `Webhook` | `(tenantId, instanceId)` | `WhatsappInstance(tenantId, id)` | `Restrict` | Yes (`instanceId?`) | Yes |
| `Message` | `(tenantId, instanceId)` | `WhatsappInstance(tenantId, id)` | `Cascade` | No | Yes |
| `UsageRecord` | `(tenantId, instanceId)` | `WhatsappInstance(tenantId, id)` | `Cascade` | No | Yes |
| `MessageStatusHistory` | `(tenantId, messageId)` | `Message(tenantId, id)` | `Cascade` | No | Yes |
| `WebhookDelivery` | `(tenantId, webhookId)` | `Webhook(tenantId, id)` | `Cascade` | No | Yes |

---

## 5. Index & Unique Constraint Verification
- **Message Deduplication:** `@@unique([instanceId, idempotencyKey])` and `@@unique([instanceId, direction, externalMessageId])` — valid in PostgreSQL (`NULLS DISTINCT` by default allows multiple `NULL` rows).
- **Redundant Index Found:** `User` has both `email String @unique @db.Citext` (line 88) and `@@index([email])` (line 102). `@unique` already creates a unique B-tree index in PostgreSQL.
- **Missing Index (Optional/Low):** `AuditLog.actorUserId` has no index; useful only if querying audit history by user across tenants.

---

## 6. Referential Action Review
- `Tenant` cascade deletes `WhatsappInstance`, `ApiToken`, `Webhook`, `Message`, `MessageStatusHistory`, `WebhookDelivery`, `UsageRecord`, `AuditLog`.
- **Note on `Restrict` + `Cascade` Interaction:** If a `Tenant` is ever *hard-deleted* while having `ApiToken` or `Webhook` rows with non-null `instanceId`, `WhatsappInstance` deletion (`Cascade` from `Tenant`) can collide with `onDelete: Restrict` on `ApiToken`/`Webhook` → `WhatsappInstance` depending on PostgreSQL FK check order. Soft-deleting `Tenant`/`WhatsappInstance` avoids this in normal operation, and test/GDPR hard-deletes should delete `ApiToken`/`Webhook` before `WhatsappInstance` (or use `onDelete: NoAction`).

---

## 7. Security Schema Review
- **Schema-level protections confirmed:** Hash-only `ApiToken` (`tokenHash` + `tokenPrefix`, no `tokenEncrypted`), `WhatsappAuthState.dataEncrypted` + `keyVersion`, `Webhook.secretEncrypted`, `AuthSession` refresh token hash + `tokenFamilyId`.
- **Runtime security still pending (expected for later phases):** Argon2id hashing, AES-256-GCM encryption service, SHA-256 token generation/verification, `TenantGuard`, `ApiTokenGuard`, SSRF URL validation, and `TenantMembership` last-`OWNER` transactional guard are **not yet implemented** (schema alone does not enforce runtime encryption).

---

## 8. PostgreSQL & Prisma Compatibility Findings
- **Prisma `6.19.3`:** Fully supports `postgresqlExtensions`, `extensions = [citext]`, `@db.Citext`, `@db.Uuid`, `@db.Date`, `Json`, `String[]`, enum arrays (`WebhookEvent[]`), and composite FKs.
- **`citext` Prerequisite:** Initial migration will emit `CREATE EXTENSION IF NOT EXISTS "citext";`. Target PostgreSQL user must have permission to create extensions (standard on Render, Neon, Supabase, and local Docker `postgres:16-alpine`).

---

## 9. Migration Readiness Assessment
- No live database connection or migration files exist yet.
- `prisma format --check`, `prisma validate`, and `npm run build` all pass cleanly.
- Schema ordering in Prisma migrations handles table creation before FK constraints automatically.

---

## 10. Unresolved Decisions (Owner Sign-Off Needed Before Migration/ETL)
1. **Clean DB vs. Legacy MySQL Import:** Confirm whether Phase 2C starts with a clean PostgreSQL database or requires an ETL script for `xoftapi_cpanel_db.sql` (`smartxoftapi`, instance `7100468340`).
2. **Legacy `$2y$` Bcrypt Compatibility:** Only needed if importing legacy `users` from `xoftapi_cpanel_db.sql`.
3. **Redundant `User(email)` Index & `onDelete: NoAction`:** Confirm whether to clean up `@@index([email])` and optionally switch `ApiToken`/`Webhook` composite FK `onDelete` from `Restrict` to `NoAction` before generating the first migration.

---

## 11. Issues Classified by Severity

| Severity | Location | Issue & Recommended Correction |
| :--- | :--- | :--- |
| **BLOCKER** | — | None found. |
| **HIGH** | — | None found (all 6 composite FKs, hash-only tokens, encrypted auth state, and deduplication constraints are present). |
| **MEDIUM** | `prisma/schema.prisma:102` | **Redundant index:** `@@index([email])` duplicates the unique index created by `email @unique` (line 88). **Fix:** Remove `@@index([email])` before initial migration. |
| **MEDIUM** | `prisma/schema.prisma:199,287` | **`Restrict` vs `Cascade` on `Tenant` hard-delete:** Hard-deleting a `Tenant` with instance-scoped `ApiToken`/`Webhook` may trigger FK `23503` against `WhatsappInstance` (`onDelete: Restrict`). **Fix:** Either keep `Restrict` and always delete `ApiToken`/`Webhook` first during hard-delete, or use `onDelete: NoAction`. |
| **MEDIUM** | `prisma/schema.prisma:88,108,163` | **Soft-delete + global `@unique`:** `User.email`, `Tenant.slug`, and `WhatsappInstance.instanceCode` block reuse after soft-delete (`deletedAt != null`). **Fix:** Document suffixing on soft-delete or use partial unique indexes (`WHERE deleted_at IS NULL`) in SQL migration. |
| **LOW** | `prisma/schema.prisma:355-367` | **Missing `AuditLog(actorUserId)` index:** Add `@@index([actorUserId])` if per-user audit queries are needed. |
| **LOW** | `PRISMA_SCHEMA_IMPLEMENTATION_REPORT.md` | **Report typo:** Phase 2B response said "11 enums" while listing 10 enums (`schema.prisma` has 10). |

---

## 12. Explicit Phase 2C Recommendation
**READY FOR PHASE 2C MIGRATION** — There are **0 BLOCKER** and **0 HIGH** issues. Removing the redundant `@@index([email])` on `User` and confirming the clean-DB start decision are the only recommended pre-migration steps before running `prisma migrate dev`.
