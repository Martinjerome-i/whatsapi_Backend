# WhatsApp Engine Critical Risk Assessment

| Severity | Risk | Evidence in Existing Code / Mitigation for Target Architecture |
| :--- | :--- | :--- |
| **CRITICAL** | Unencrypted filesystem session storage (`./sessions/<code/>`) | `wa-engine/server.js` uses `useMultiFileAuthState`. Mitigate with AES-256-GCM encrypted `WhatsappAuthState` in PostgreSQL. |
| **CRITICAL** | Multi-worker session conflict / duplicate sockets | `wa-engine` uses local `Map` with no distributed lock. Mitigate with Redis lease lock `wa:lock:instance:<instanceId>` before opening sockets. |
| **CRITICAL** | Missing inbound & ACK listeners | `wa-engine/server.js` has no `messages.upsert`, `messages.update`, or `message-receipt.update`. Mitigate by implementing full event handlers in `WhatsAppEventHandler`. |
| **HIGH** | Duplicate socket creation on rapid `/start` or reconnect | `server.js` checks `authorized \|\| connecting`, but async `useMultiFileAuthState` + `fetchLatestBaileysVersion` creates a race window before `sessions.set` or during `setTimeout` reconnect. Mitigate with per-instance mutex + Redis lock. |
| **HIGH** | Lost authentication writes on crash | `creds.update` / Signal key writes must be persisted atomically in PostgreSQL rather than debounced in memory without flush. |
| **HIGH** | Reconnection storms | `server.js` uses fixed `3000ms` `setTimeout` forever on any non-logout close. Mitigate with exponential backoff + jitter + max retry threshold + `DISCONNECTED` state. |
| **HIGH** | Abrupt shutdown corrupting sockets / losing in-flight writes | `wa-engine` has no `SIGTERM`/`SIGINT` handler. Mitigate by closing all sockets cleanly (`sock.end`) and flushing pending auth writes in `onModuleDestroy`. |
| **HIGH** | Duplicate inbound / ACK processing | Mitigate with `@@unique([instanceId, direction, externalMessageId])` on `Message` and idempotent status transition checks. |
| **MEDIUM** | Stale Redis locks after Worker crash | Mitigate with bounded TTL + periodic lock renewal + fencing token / owner ID check on release. |
| **MEDIUM** | Encryption key rotation (`WhatsappAuthState.keyVersion`) | Support `keyVersion` in `WhatsappAuthState` so old keys can be decrypted and re-encrypted lazily on write. |
| **MEDIUM** | Memory leaks from uncleaned Baileys event listeners / QR buffers | Remove all `sock.ev` listeners and delete Map entries on close/logout; store QR only in Redis with TTL. |
| **MEDIUM** | Outbound message ordering & pacing under concurrency | Preserve per-instance serialized delay scheduling (`minDelaySec`..`maxDelaySec`) via Redis/BullMQ delayed jobs. |
| **LOW** | `fetchLatestBaileysVersion()` network dependency on every connect | Cache fetched WA Web version with a safe fallback version. |
