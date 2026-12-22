# Migration Plan — Legacy MySQL (`xoftapi`) to PostgreSQL (`whatsapi_Backend`)

## 1. Source Schema Assessment (`xoftapi_cpanel_db.sql`)
- **Existing Tables:** `users` (1 row), `instances` (1 row: `7100468340`), `message_logs` (6 rows), `incoming_messages` (19 rows), plus Laravel infrastructure tables (`cache`, `cache_locks`, `jobs`, `job_batches`, `failed_jobs`, `migrations`, `password_reset_tokens`, `sessions`).
- **Known Schema Drift:** `xoftapi/database/migrations/2026_01_01_000003_add_media_fields_to_message_logs_table.php` defines `media_url`, `media_path`, `media_name`, `media_mime` on `message_logs`, **which are missing from `xoftapi_cpanel_db.sql`**. Any ETL script must treat those columns as optional (`NULL` if absent).

---

## 2. Table & Column Mapping

| Legacy MySQL (`xoftapi`) | Target PostgreSQL (`whatsapi_Backend`) | Transformation Rules |
| :--- | :--- | :--- |
| `users` | `User` + `Tenant` + `TenantMembership` | Generate UUIDs; create 1 default `Tenant` per legacy user (`role = OWNER`). Re-hash or flag legacy bcrypt `$2y$` passwords for reset/upgrade on next login. |
| `instances` | `WhatsappInstance` + `ApiToken` + `Webhook` | Map `instance_code` (`7100468340`), `name`, `phone_number`, `daily_limit`. Map `status` string to `InstanceStatus` enum. Hash `api_token` with SHA-256 into `ApiToken` (with `tokenPrefix`). If `webhook_url` is non-null, create a `Webhook` row. |
| `message_logs` | `Message` (`direction = OUTBOUND`) + `MessageStatusHistory` | Map `recipient_phone` → `remoteJid`, `message` → `body`, `status` → `MessageStatus` enum, `external_message_id`, `scheduled_at`, `sent_at`, `error_message`. Handle missing `media_*` columns as `NULL`. |
| `incoming_messages` | `Message` (`direction = INBOUND`, `status = RECEIVED`) | Map `sender_jid` → `remoteJid`, `sender_name` → `remoteName`, `body`, `external_message_id`, `received_at`. |
| `wa-engine/sessions/<code >/*.json` | `WhatsappAuthState` | **Optional one-time import** (or re-scan QR): read JSON files, encrypt with AES-256-GCM, insert by `(instanceId, keyType, keyId)`. |
| `cache`, `jobs`, `sessions`, `migrations` | **Dropped** | Not migrated (replaced by Redis/BullMQ and Prisma migrations). |

---

## 3. Migration Execution Strategy (Future Phase)
1. **Fresh Prisma Schema First:** Run `prisma migrate deploy` on an empty PostgreSQL database.
2. **Idempotent ETL Script (if legacy data import is needed):**
   - Maintain an in-memory map `oldInstanceId -> newInstanceUuid` and `oldUserId -> newUserUuid`.
   - Wrap user + tenant + instance creation in a transaction.
   - Batch-insert `Message` rows using `createMany({ skipDuplicates: true })`.
3. **Verification:** Compare row counts (`users`, `instances`, `message_logs + incoming_messages`) and verify `WhatsappInstance.instanceCode` uniqueness.
