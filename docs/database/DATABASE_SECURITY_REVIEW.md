# Database Security Review (Finalized)

## 1. API Token Security (Show-Once, Hash-Only Policy)
- **Policy:**
  - Generate 32 cryptographically random bytes (`crypto.randomBytes(32)`) prefixed with `wa_live_`.
  - Store `tokenPrefix` (first 12 chars) for UI identification.
  - Store `tokenHash = sha256(rawToken)` (`@unique`) for O(1) indexed lookup.
  - **Never store `tokenEncrypted` or any recoverable copy.** Return the raw token once on creation only.
  - Support `revokedAt` and `expiresAt` for immediate invalidation.

---

## 2. Baileys Authentication State Persistence & Encryption

### 2.1 Encryption Envelope & Key Management
- **Algorithm:** **AES-256-GCM** with a fresh 12-byte random nonce (`iv`) per write and 16-byte `authTag`.
- **Serialization:** Baileys `BufferJSON.replacer` on write, `BufferJSON.reviver` on read.
- **Stored Format:** `v1:<iv_base64>:<authTag_base64>:<ciphertext_base64>` in `WhatsappAuthState.dataEncrypted`, alongside `keyVersion` (`Int`).
- **Key Management:** 32-byte master key stored **outside PostgreSQL** in `SESSION_ENCRYPTION_KEY` (Render Secret / env var), never in the database.

### 2.2 Durable Write Strategy (Zero-Loss Guarantee)
A debounce-only flush risks losing Signal ratchet/pre-key updates during an unexpected `SIGKILL` or OOM crash, which causes `Bad MAC` decryption failures on reconnect. Therefore:
1. **`creds` & `app-state-sync-key`:** **Immediate synchronous transactional `UPSERT`** to PostgreSQL on `creds.update`.
2. **Signal `keys` (`session`, `pre-key`, `sender-key`, `lid-mapping`, `tctoken`):** **In-memory L1 read cache + immediate batched `UPSERT` per `SignalKeyStore.set(data)` call** (1 PostgreSQL round-trip per batch, `await`ed before the Baileys operation completes). This eliminates debounce-window data loss while keeping DB round-trips minimal.
3. **Crash Recovery & Graceful Shutdown:** On `SIGTERM`/`SIGINT`, pause BullMQ workers, await any in-flight `UPSERT` promises, close sockets cleanly (`sock.ws.close()`, never `logout()`), and release Redis ownership locks (`wa:owner:<instanceId>`).
4. **Single-Instance Ownership:** Redis distributed lock (`wa:owner:<instanceId>`, TTL + heartbeat renewal) ensures only one worker process can hold a live socket per `instanceId`.

---

## 3. User Auth, Refresh Token Rotation & Webhook Secrets
- **User Email:** Normalized to lowercase (`trim().toLowerCase()`) and stored with `@db.Citext` + `@unique` to prevent case-duplicate accounts.
- **Passwords:** Hashed with **Argon2id**.
- **Refresh Token Rotation & Reuse Detection (`AuthSession`):**
  - Store `SHA-256(refreshToken)` in `refreshTokenHash` with a shared `tokenFamilyId`.
  - On refresh: revoke old session (`revokedAt = now()`, `replacedBySessionId = newId`) and issue a new session in the same `tokenFamilyId`.
  - **Reuse Detection:** If an already-revoked `refreshTokenHash` is presented, immediately revoke **all** sessions in that `tokenFamilyId` and log a security `AuditLog` event.
- **Webhook Secrets:** Encrypted with AES-256-GCM (`Webhook.secretEncrypted`) using the same external key management pattern; decrypted in memory only when signing `X-Webhook-Signature`.

---

## 4. Deduplication, Concurrency & Audit Integrity
- **Message Deduplication:**
  - Outbound: `@@unique([instanceId, idempotencyKey])` (PostgreSQL `NULLS DISTINCT` allows multiple rows with `idempotencyKey = NULL`).
  - Inbound/Outbound WA ID: `@@unique([instanceId, direction, externalMessageId])`.
- **Usage Counter Concurrency:** Real-time pacing uses Redis atomic `INCR`; durable `UsageRecord` uses PostgreSQL `INSERT ... ON CONFLICT (instance_id, usage_date) DO UPDATE`.
- **Audit Log Integrity:** Append-only (`AuditLog` has no `updatedAt` and is never updated/deleted by tenant users); `actorUserId` uses `onDelete: SetNull` to preserve history if a user is removed.
