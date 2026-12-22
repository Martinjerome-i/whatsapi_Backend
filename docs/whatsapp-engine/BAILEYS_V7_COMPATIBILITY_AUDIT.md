# Baileys v7 Compatibility Audit

**Target Library:** `@whiskeysockets/baileys` `^7.2.3` (already declared in `wa-engine/package.json`)  
**Backend Target:** `D:\GitHub\whatsappapi\whatsapi_Backend` (TypeScript `NodeNext` ESM, NestJS 11)

---

## 1. Existing Baileys API Usage in `wa-engine/server.js`

| API / Event | Current Usage in `wa-engine/server.js` | Status / Compatibility Notes |
| :--- | :--- | :--- |
| `makeWASocket` (default import) | `makeWASocket({ version, auth: state, logger: pino({ level: 'silent' }), browser: ['XoftAPI', 'Chrome', '1.0.0'], syncFullHistory: false })` | Compatible with Baileys v7 ESM (`NodeNext`); new backend should use `makeWASocket` with `printQRInTerminal: false` (or omit deprecated terminal QR) and structured logger adapter |
| `fetchLatestBaileysVersion()` | Called on every `startInstance` (lines 80) | Works, but network call on every reconnect adds latency/failure risk if GitHub/WA version endpoint is unreachable; should cache version with fallback |
| `useMultiFileAuthState(sessionPath)` | Stores `creds.json` and per-key JSON files on local disk (`./sessions/<code/>`) | **Incompatible with stateless/ephemeral containers (Render) and multi-tenant encryption requirements.** Must be replaced with PostgreSQL-backed `WhatsappAuthState` using `BufferJSON` + AES-256-GCM |
| `DisconnectReason.loggedOut` | Checked against `(lastDisconnect?.error instanceof Boom) ? lastDisconnect.error.output?.statusCode : null` | Compatible; additional `DisconnectReason` values (`restartRequired`, `timedOut`, `connectionReplaced`, `badSession`, `multideviceMismatch`) should be handled explicitly |
| `sock.ev.on('creds.update', saveCreds)` | Saves credentials on update | Compatible; in custom DB auth state, must serialize with `BufferJSON.replacer` and persist atomically |
| `sock.ev.on('connection.update', ...)` | Handles `qr`, `connection === 'open'`, `connection === 'close'` | Compatible; QR rendered via `qrcode` (`QRCode.toDataURL`) |
| `sock.logout()` / `sock.end(undefined)` | Called on `POST /instances/:code/logout` with 6s `Promise.race` timeout | Compatible |
| `sock.sendMessage(jid, payload)` | Sends `{ text }`, `{ image: buffer, mimetype, caption }`, or `{ document: buffer, mimetype, fileName, caption }` | Compatible; returns `WAMessage` with `result?.key?.id` |

---

## 2. Missing Baileys v7 Events & Capabilities

1. **Pairing Code Auth:** `sock.requestPairingCode(phoneNumber)` is **not implemented** in `wa-engine`.
2. **Inbound Messages (`messages.upsert`):** Not registered in `wa-engine/server.js`. Required for receiving text/media messages and recording `Message` (`INBOUND`).
3. **Message Status / ACK Updates (`messages.update`, `message-receipt.update`):** Not registered. Required for tracking `SENT` -> `DELIVERED` -> `READ` -> `FAILED` in `MessageStatusHistory`.
4. **History Sync (`messaging-history.set`):** Not registered (`syncFullHistory: false`).
5. **Group & Contact Updates (`groups.update`, `contacts.update`):** Not registered.
6. **Signal Key Cache (`makeCacheableSignalKeyStore`):** Not used in `wa-engine`; recommended in Baileys v7 for custom DB auth-state adapters to avoid excessive DB reads on every message encryption/decryption.

---

## 3. ESM / `NodeNext` Compatibility Notes

- `whatsapi_Backend/tsconfig.json` already uses `"module": "NodeNext"` and `"moduleResolution": "NodeNext"`, and `package.json` sets `"type": "module"`, which matches `@whiskeysockets/baileys` v7.2.3 ESM exports without CommonJS interop issues.
- `@whiskeysockets/baileys` is NOT yet installed in `whatsapi_Backend/package.json` (audit only; do not install in Phase 4.1).
