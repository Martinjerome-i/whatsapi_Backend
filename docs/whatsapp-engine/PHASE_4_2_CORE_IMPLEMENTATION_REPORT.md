# Phase 4.2 — WhatsApp Engine Core Architecture & Baileys Integration Report

**Date:** 2026-12-22  
**Project:** `D:\GitHub\whatsappapi\whatsapi_Backend`  
**Baileys Version:** `@whiskeysockets/baileys` `7.2.3` (ESM, `NodeNext`)

---

## 1. Module Architecture (`src/modules/whatsapp/`)

- **`WhatsAppModule.forRoot()` (`whatsapp.module.ts`):** Registered in `AppModule`. Conditionally registers `WhatsAppSocketManager` **only** when `process.env.IS_WORKER_RUNTIME === 'true'`, ensuring the API runtime never instantiates or owns Baileys sockets.
- **`WhatsAppEngineConfig` (`whatsapp-engine.config.ts`):** Validates `SESSION_ENCRYPTION_KEY` (64-char hex / 32 bytes), provides lock TTL (`30000` ms), lock renewal interval (`10000` ms), and browser tuple.
- **`WhatsAppAuthStateService` (`whatsapp-auth-state.service.ts`):** PostgreSQL-backed Baileys authentication state using `WhatsappAuthState`, `BufferJSON`, `makeCacheableSignalKeyStore`, and AES-256-GCM encryption.
- **`WhatsAppInstanceLockService` (`whatsapp-instance-lock.service.ts`):** Distributed Redis lease lock (`wa:lock:instance:<instanceId>`) with unique worker ownership token and Lua ownership-checked renewal/release.
- **`WhatsAppSocketManager` (`whatsapp-socket.manager.ts`):** Worker-only Baileys socket lifecycle manager (`startSocket`, `disconnectInstance`, `logoutInstance`, `onModuleDestroy`).
- **`WhatsAppConnectionService` (`whatsapp-connection.service.ts`):** Safe facade for querying `WhatsappInstance` state and delegating Worker-only socket operations.

---

## 2. Encrypted Authentication State & Persistence Lifecycle

- **Encryption:** AES-256-GCM (`v1:<iv_b64>:<authTag_b64>:<ciphertext_b64>`) using `SESSION_ENCRYPTION_KEY` (never logged, never written to disk).
- **Serialization:** Uses Baileys `BufferJSON.replacer` and `BufferJSON.reviver` so `Buffer` fields in `creds` and Signal keys round-trip accurately.
- **Signal Key Store:** Wraps Prisma `WhatsappAuthState` in Baileys `makeCacheableSignalKeyStore` for L1 caching while persisting `creds.update` and `keys.set` batches atomically inside `prisma.$transaction`.
- **Flush & Error Propagation:** Tracks in-flight writes per `instanceId` (`flushPendingWrites`) for clean shutdown and propagates database errors rather than swallowing failed writes.

---

## 3. Redis Distributed Lock & Worker Socket Ownership

- **Acquire:** `SET wa:lock:instance:<instanceId> <pid:uuid> PX 30000 NX`. Fails closed (`redis_unavailable`) if Redis is offline.
- **Renew & Release:** Atomic Lua scripts verify `GET == token` before `PEXPIRE` or `DEL`, preventing one worker from renewing or deleting another worker's lock.
- **Socket Lifecycle:**
  - Duplicate `startSocket` calls for the same `instanceId` return the existing active entry or await the in-flight initialization.
  - Periodic renewal timer tears down the socket if the Redis lock is lost.
  - Registers `creds.update` and `connection.update` (`CONNECTING`, `QR`, `AUTHORIZED`, `DISCONNECTED`, `LOGGED_OUT`).
  - `onModuleDestroy` flushes pending auth writes, closes all active sockets (`sock.end`), and releases owned Redis locks.

---

## 4. Verification Results

Executed in `D:\GitHub\whatsappapi\whatsapi_Backend`:

| Check | Result | Notes |
| :--- | :--- | :--- |
| `npx prisma validate` | Passed | Exit code `0` |
| `npx prisma generate` | Passed | Prisma Client v6.19.3 |
| `npx tsc --noEmit` | Passed | Exit code `0` |
| `npm run build` | Passed | `nest build` exit code `0` |
| Full Test Suite (`test/auth/*.test.mjs`, `test/database/*.test.mjs`, `test/email/*.test.mjs`, `test/security/*.test.mjs`, `test/security/tenant-isolation/*.test.mjs`, `test/tenants/*.test.mjs`, `test/whatsapp/*.test.mjs`) | **53 / 53 Passed** | `0` failed, `0` skipped, `0` cancelled |
| Fastify API Runtime Boot | Passed | `FASTIFY_API_OK fastify` |
| Worker Application Context Boot | Passed | `WORKER_CTX_OK` |

---

## 5. Files Created / Modified

### Created
- `src/modules/whatsapp/whatsapp-engine.config.ts`
- `src/modules/whatsapp/whatsapp-auth-state.service.ts`
- `src/modules/whatsapp/whatsapp-instance-lock.service.ts`
- `src/modules/whatsapp/whatsapp-socket.manager.ts`
- `src/modules/whatsapp/whatsapp-connection.service.ts`
- `src/modules/whatsapp/whatsapp.module.ts`
- `test/whatsapp/01-whatsapp-core.test.mjs`
- `docs/whatsapp-engine/PHASE_4_2_CORE_IMPLEMENTATION_REPORT.md`

### Modified
- `package.json` & `package-lock.json` (added `@whiskeysockets/baileys@7.2.3`)
- `src/app.module.ts` (registered `WhatsAppModule.forRoot()`)

---

## 6. Remaining Limitations

- Distributed lock tests (`4.2-3`) used a deterministic Redis mock because local Redis (`127.0.0.1:6379`) is offline (`ECONNREFUSED`); live Redis lock testing remains pending until Redis is running.
- Live WhatsApp Web QR/socket handshake against WhatsApp servers is not automated in unit/integration tests and will be exercised in later phases.
- QR API endpoints, instance CRUD controllers, and message send/receive pipelines are intentionally excluded from Phase 4.2.
