# Existing WhatsApp Engine Source Inventory

**Audit Date:** 2026-12-22  
**Reference Projects (Read-Only):** `D:\GitHub\whatsappapi\wa-engine`, `D:\GitHub\whatsappapi\xoftapi`

---

## 1. `wa-engine` Source Inventory

| File | Purpose | Key Details |
| :--- | :--- | :--- |
| `wa-engine/package.json` | ESM Node.js service manifest (`xoftapi-wa-engine`, v1.0.0) | Node `>=20.0.0`, `"type": "module"`, `@whiskeysockets/baileys` `^7.2.3`, `express` `^4.21.2`, `@hapi/boom` `^10.0.1`, `pino` `^9.6.0`, `qrcode` `^1.5.4` |
| `wa-engine/server.js` | Monolithic single-file Express + Baileys engine (323 lines) | Holds in-memory `sessions = new Map()`, Express HTTP server (`PORT`/`ENGINE_PORT` default `3001`), `useMultiFileAuthState('./sessions/<code>')`, `makeWASocket`, `startInstance`, `buildWhatsAppPayload`, `restoreExistingSessions`, and HTTP routes |
| `wa-engine/sessions/` | Local filesystem Baileys auth-state directory | Contains `7100468340/` (`creds.json` and Signal key files) |

### `wa-engine/server.js` Component Breakdown

- **Entrypoint & HTTP Server (lines 13–19, 319–322):** Express JSON middleware (`limit: '25mb'`), listens on `HOST:PORT` (`0.0.0.0:3001`), calls `restoreExistingSessions()` on boot.
- **Auth Middleware (lines 27–33):** Shared static `X-Engine-Secret` header check (`ENGINE_SECRET || 'xoftapi-local-secret'`).
- **Gateway Notification (lines 35–47):** `notifyLaravel(payload)` posts `stateChanged` events to `LARAVEL_WEBHOOK_URL` and silently ignores errors.
- **Socket & Connection Lifecycle (lines 62–147):** `startInstance(instanceCode)` creates `./sessions/<instanceCode>`, calls `useMultiFileAuthState`, `fetchLatestBaileysVersion`, `makeWASocket`, attaches `creds.update` and `connection.update` listeners, converts QR strings to PNG Data URLs via `QRCode.toDataURL`, and schedules a fixed `3000ms` reconnect `setTimeout` on non-logout closes.
- **HTTP Endpoints:**
  - `GET /health` (lines 149–151)
  - `GET /instances/:code/status` (lines 155–157)
  - `POST /instances/:code/start` (lines 159–167)
  - `POST /instances/:code/logout` (lines 169–193)
  - `POST /instances/:code/send` (lines 259–304)

---

## 2. `xoftapi` Engine Integration Inventory

| File | Purpose | Key Details |
| :--- | :--- | :--- |
| `xoftapi/app/Services/WhatsAppEngineService.php` | HTTP client + queue pacing + daily limit service (269 lines) | Calls `wa-engine` over HTTP with `X-Engine-Secret`, enforces `daily_limit` and `5-15s` staggered delays via `Cache::lock`, creates `MessageLog`, dispatches `SendWhatsAppMessageJob` |
| `xoftapi/app/Http/Controllers/ApiGatewayController.php` | Public v1 gateway + internal engine webhook (151 lines) | `sendMessage`, `sendFileByUrl`, `sendFileByUpload`, `getState`, `getQr`, `engineWebhook` (only handles `stateChanged`) |
| `xoftapi/app/Http/Controllers/InstanceController.php` | Dashboard instance management (175 lines) | CRUD, `regenerateToken`, `start`, `liveStatus`, `logout`, `testSend` (bulk comma/newline targets) |
| `xoftapi/app/Jobs/SendWhatsAppMessageJob.php` | Laravel queue worker job (56 lines) | Calls `$engine->sendDirect(...)`, updates `MessageLog` (`sent` / `failed`), cleans up local uploaded file |
| `xoftapi/app/Jobs/ForwardWebhookJob.php` | Outbound customer webhook job (24 lines) | Exists as a job class (`Http::timeout(10)->post`), but is **not dispatched** anywhere in `ApiGatewayController` or `WhatsAppEngineService` |
| `xoftapi/routes/api.php` | API routes (14 lines) | `v1/instance/{instanceCode}/.../{apiToken}` and `internal/engine-webhook` |

---

## 3. Configuration & Environment Variables (`wa-engine`)

- `PORT` / `ENGINE_PORT` (default `3001`)
- `HOST` (default `0.0.0.0`)
- `LARAVEL_WEBHOOK_URL` (default `http://127.0.0.1:8000/api/internal/engine-webhook`)
- `ENGINE_SECRET` (default `'xoftapi-local-secret'`)

---

## 4. Unused / Disconnected Elements Found

- `ForwardWebhookJob` in `xoftapi` is defined (`app/Jobs/ForwardWebhookJob.php`) but never dispatched.
- `IncomingMessage` model exists in `xoftapi/app/Models/IncomingMessage.php`, but `wa-engine/server.js` registers **no** `messages.upsert` listener and has no inbound message forwarding.
- `wa-engine` has no graceful `SIGTERM`/`SIGINT` shutdown handler.
