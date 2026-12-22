# PHASE 2C.2 — Initial PostgreSQL Migration Report

## 1. Migration Creation & Application Status
- **Migration Name:** `20261221194000_init_whatsapp_saas`
- **Location:** `prisma/migrations/20261221194000_init_whatsapp_saas/migration.sql` (with `prisma/migrations/migration_lock.toml`)
- **Creation Note:** `npx prisma migrate dev --name init_whatsapp_saas --create-only` returned `P3014` because `whatsapp_saas_app` has `NOCREATEDB` (cannot create a Prisma shadow database). Therefore, the exact SQL was generated from `schema.prisma` using `npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script`, audited in full, and applied cleanly via `npx prisma migrate deploy`.
- **Application Status:** Applied cleanly (`_prisma_migrations` shows `20261221194000_init_whatsapp_saas`, `applied = true`).
- **`npx prisma migrate status`:** `1 migration found in prisma/migrations — Database schema is up to date!`

---

## 2. Live PostgreSQL Schema Verification (`whatsapp_saas_dev`)
- **Application Tables (14):** `ApiToken`, `AppSetting`, `AuditLog`, `AuthSession`, `Message`, `MessageStatusHistory`, `Tenant`, `TenantMembership`, `UsageRecord`, `User`, `Webhook`, `WebhookDelivery`, `WhatsappAuthState`, `WhatsappInstance` (plus Prisma internal `_prisma_migrations`).
- **Enum Types (10):** `AuditActorType`, `InstanceStatus`, `MessageDirection`, `MessageStatus`, `MessageType`, `TenantPlanTier`, `TenantRole`, `TenantStatus`, `WebhookDeliveryStatus`, `WebhookEvent`.
- **`citext` Extension:** Installed (`extversion = 1.6`); `User.email` is `CITEXT NOT NULL` with unique index `User_email_key`.
- **Total Foreign Keys:** **20**, including all **6 composite foreign keys**:
  1. `ApiToken_tenantId_instanceId_fkey`: `ApiToken(tenantId, instanceId)` → `WhatsappInstance(tenantId, id)` (`ON DELETE RESTRICT`)
  2. `Webhook_tenantId_instanceId_fkey`: `Webhook(tenantId, instanceId)` → `WhatsappInstance(tenantId, id)` (`ON DELETE RESTRICT`)
  3. `Message_tenantId_instanceId_fkey`: `Message(tenantId, instanceId)` → `WhatsappInstance(tenantId, id)` (`ON DELETE CASCADE`)
  4. `MessageStatusHistory_tenantId_messageId_fkey`: `MessageStatusHistory(tenantId, messageId)` → `Message(tenantId, id)` (`ON DELETE CASCADE`)
  5. `UsageRecord_tenantId_instanceId_fkey`: `UsageRecord(tenantId, instanceId)` → `WhatsappInstance(tenantId, id)` (`ON DELETE CASCADE`)
  6. `WebhookDelivery_tenantId_webhookId_fkey`: `WebhookDelivery(tenantId, webhookId)` → `Webhook(tenantId, id)` (`ON DELETE CASCADE`)

---

## 3. Security & SQL Audit Verification
- **API Tokens:** Only `tokenPrefix` (`VARCHAR(16)`) and `tokenHash` (`VARCHAR(64)`) with unique index `ApiToken_tokenHash_key`. No plaintext or encrypted token column.
- **Baileys Auth State:** `WhatsappAuthState` uses composite PK `("instanceId", "keyType", "keyId")` with `dataEncrypted` (`TEXT`) and `keyVersion` (`INTEGER`).
- **Deduplication:** `Message_instanceId_idempotencyKey_key` and `Message_instanceId_direction_externalMessageId_key` present.
- **No legacy tables or data:** Zero legacy `xoftapi` tables or records imported.

---

## 4. Exact Files Created
- `prisma/migrations/migration_lock.toml`
- `prisma/migrations/20261221194000_init_whatsapp_saas/migration.sql`
- `docs/database/PHASE_2C_2_INITIAL_MIGRATION_REPORT.md`

---

## 5. Warnings & Deviations
- **Deviation (Non-blocking):** Used `prisma migrate diff --from-empty --to-schema-datamodel` instead of `prisma migrate dev --create-only` due to `P3014` (`whatsapp_saas_app` lacks `CREATEDB` for shadow DB). For future migrations in dev, either grant `CREATEDB` temporarily or use `prisma migrate diff` / configured `shadowDatabaseUrl`.
