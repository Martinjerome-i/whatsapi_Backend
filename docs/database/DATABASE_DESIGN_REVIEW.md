# Database Design Review & Finalization Summary

This document summarizes the critical review of the Phase 2A database architecture (`whatsapi_Backend/docs/database/`).

---

## 1. Issues Found in Initial Phase 2A Design
1. **Missing Composite Foreign Keys (Cross-Tenant Link Risk):** `ApiToken`, `Webhook`, `Message`, `MessageStatusHistory`, `WebhookDelivery`, and `UsageRecord` referenced `tenantId` and `instanceId`/`messageId`/`webhookId` as independent FKs. A bug in application code could have linked `ApiToken(Tenant A)` to `WhatsappInstance(Tenant B)`.
2. **`MessageStatusHistory` Missing `previousStatus`:** Only recorded a single `status` field instead of explicit `previousStatus` → `newStatus` transitions.
3. **Baileys Debounce-Only Persistence Risk:** A 250–500ms debounce window risked losing Signal ratchet/pre-key updates on `SIGKILL`/OOM crash, causing `Bad MAC` decryption errors on reconnect.
4. **Refresh Token Reuse Detection Missing:** `AuthSession` lacked `tokenFamilyId` and `replacedBySessionId` for detecting stolen refresh token replay.
5. **Email Case Normalization:** Needed explicit lowercase normalization + `CITEXT` note to prevent case-duplicate accounts.

---

## 2. Corrections Made
1. **Composite Foreign Keys Added:** Added `@@unique([tenantId, id])` on `WhatsappInstance`, `Message`, and `Webhook`, and composite FKs `(tenantId, instanceId)`, `(tenantId, messageId)`, and `(tenantId, webhookId)` on all child tables. Documented `onDelete: Restrict` for nullable `instanceId` (`ApiToken`, `Webhook`) due to PostgreSQL `MATCH SIMPLE` + `SET NULL` behavior.
2. **`MessageStatusHistory` Updated:** Replaced `status` with `previousStatus (MessageStatus?)` and `newStatus (MessageStatus)`.
3. **Durable Baileys Write Strategy:** Replaced debounce-only flushing with immediate synchronous `UPSERT` for `creds`/`app-state-sync-key` and **awaited per-batch `UPSERT`** for `SignalKeyStore.set()` calls, backed by an L1 read cache.
4. **Refresh Token Family Tracking:** Added `tokenFamilyId` and `replacedBySessionId` to `AuthSession`.
5. **API Token Policy Reaffirmed:** Strictly `tokenHash` (SHA-256) + `tokenPrefix` only; `tokenEncrypted` permanently excluded.

---

## 3. Final Model Inventory (14 Models)
1. `User` — Global user identity (`@db.Citext` email, Argon2id hash, soft delete)
2. `Tenant` — Organization/workspace boundary (soft delete)
3. `TenantMembership` — `User` ↔ `Tenant` with `TenantRole` (`OWNER`, `ADMIN`, `MEMBER`)
4. `AuthSession` — Refresh token rotation & family-based reuse detection
5. `WhatsappInstance` — 10-digit `7100xxxxxx` instance, status lifecycle, pacing config, `@@unique([tenantId, id])`
6. `ApiToken` — Show-once Bearer token (`tokenHash`, `tokenPrefix`, composite FK to `WhatsappInstance`)
7. `Message` — Unified `OUTBOUND` | `INBOUND` log, R2 `mediaKey`, `idempotencyKey`, `externalMessageId`
8. `MessageStatusHistory` — Append-only `previousStatus` → `newStatus` transitions
9. `Webhook` — Endpoint URL, `secretEncrypted`, `WebhookEvent[]`, composite FK to `WhatsappInstance`
10. `WebhookDelivery` — Payload, retries, HTTP response, composite FK to `Webhook`
11. `WhatsappAuthState` — AES-256-GCM encrypted Baileys `creds` & Signal `keys`
12. `UsageRecord` — Daily per-instance counters, composite FK to `WhatsappInstance`
13. `AuditLog` — Immutable tenant/system security audit trail
14. `AppSetting` — Global platform configuration flags

*(Omitted intentionally: `Permission` join table — covered by `TenantRole` enum; `QueueJob` table — owned by Redis/BullMQ.)*

---

## 4. Remaining Trade-offs & Unresolved Decisions
- **Trade-offs:** PostgreSQL RLS deferred for MVP in favor of composite FKs + `tenantId` repository scoping; monthly partitioning on `Message` deferred until >10M rows; `String[]`/`WebhookEvent[]` arrays used instead of join tables.
- **Unresolved Decisions (see `OPEN_DECISIONS.md`):**
  1. Whether to run an ETL import from `xoftapi_cpanel_db.sql` or start with a clean PostgreSQL database.
  2. Whether legacy `$2y$` bcrypt password fallback is needed.
  3. Confirming `prisma/schema.prisma` `citext` PostgreSQL extension availability on the target Managed PostgreSQL provider.
