# Session Management Audit & Migration Requirements

## 1. Current `wa-engine` Session Storage & Lifecycle

- **Storage Mechanism:** `useMultiFileAuthState(path.join('./sessions', instanceCode))` writes unencrypted `creds.json` and Signal key JSON files to local disk (`wa-engine/sessions/7100468340/`).
- **In-Memory Registry:** `const sessions = new Map()` stores `{ sock, status, qr, phone }` keyed by `instanceCode`.
- **Startup Restoration:** `restoreExistingSessions()` iterates subdirectories of `./sessions` and calls `startInstance(dir.name)` sequentially without tenant awareness or distributed locking.
- **Logout & Cleanup:** `POST /instances/:code/logout` calls `sock.logout()` (with 6s timeout), deletes from `sessions` Map, and runs `fs.rmSync(sessionPath, { recursive: true, force: true })`.
- **Disconnect & Reconnect:** On `connection === 'close'`, if `statusCode !== DisconnectReason.loggedOut`, schedules `setTimeout(() => startInstance(instanceCode), 3000)`.
- **Gaps Identified:**
  1. Plaintext credentials on disk (no encryption at rest).
  2. Not portable across ephemeral/containerized Worker deployments.
  3. No distributed lock: two Worker processes would open competing sockets for the same `instanceCode`, causing `DisconnectReason.connectionReplaced` loops.
  4. No `SIGTERM`/`SIGINT` graceful socket shutdown.

---

## 2. Target Backend Compatibility (`whatsapi_Backend`)

The PostgreSQL schema in `whatsapi_Backend/prisma/schema.prisma` already defines:

- **`WhatsappInstance`:** `id` (UUID), `tenantId` (FK -> `Tenant`), `instanceCode` (`@unique @db.VarChar(20)`), `status` (`InstanceStatus`: `NOT_AUTHORIZED`, `CONNECTING`, `QR`, `AUTHORIZED`, `DISCONNECTED`, `LOGGED_OUT`), `phoneNumber`, `dailyLimit`, `minDelaySec`, `maxDelaySec`, `lastConnectedAt`, `lastDisconnectedAt`, `deletedAt`, and `@@unique([tenantId, id])`.
- **`WhatsappAuthState`:** Composite PK `@@id([instanceId, keyType, keyId])`, `dataEncrypted` (`@db.Text`), `keyVersion` (`Int @default(1)`), `updatedAt`, `onDelete: Cascade` from `WhatsappInstance`.

### Required Adapter Design

1. **Custom Baileys Auth State Adapter (`WhatsappAuthStateService`):**
   - Replaces `useMultiFileAuthState` with PostgreSQL `WhatsappAuthState` rows scoped by `instanceId`.
   - Serializes/deserializes keys and `creds` using Baileys `BufferJSON.replacer` / `BufferJSON.reviver`.
   - Encrypts/decrypts payloads using **AES-256-GCM** with `SESSION_ENCRYPTION_KEY` (32-byte hex key already validated in `src/config/env.validation.ts`), storing `keyVersion` + nonce + auth tag + ciphertext in `dataEncrypted`.
   - Uses `makeCacheableSignalKeyStore` in-memory per active socket while persisting `creds.update` and `keys.set` atomically inside Prisma transactions (never debounce-only without flush on shutdown).
2. **Distributed Instance Locking (`Redis`):**
   - Before opening a socket in the Worker, acquire a Redis lease lock (`wa:lock:instance:<instanceId>`) with TTL + renewal heartbeat so only one Worker owns a given `WhatsappInstance` socket at any time.
3. **Worker-Only Socket Ownership:**
   - API runtime (`src/main.ts`) NEVER opens Baileys sockets; it creates/reads `WhatsappInstance` records in PostgreSQL and dispatches commands (`start`, `logout`, `send`) to the Worker via BullMQ/Redis.
