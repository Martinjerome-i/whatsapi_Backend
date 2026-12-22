# Existing Functionality Feature Matrix

**Sources Audited:** `wa-engine/server.js`, `xoftapi/app/Services/WhatsAppEngineService.php`, `xoftapi/app/Http/Controllers/InstanceController.php`, `xoftapi/app/Http/Controllers/ApiGatewayController.php`, `xoftapi/app/Jobs/SendWhatsAppMessageJob.php`, `xoftapi/app/Jobs/ForwardWebhookJob.php`

| Feature | Status | Evidence / Notes |
| :--- | :--- | :--- |
| Create WhatsApp instance | Implemented (xoftapi) | `InstanceController::store` creates `Instance` with 10-digit `instance_code` |
| Generate instance code | Implemented (xoftapi) | `Instance::generateInstanceCode()` |
| Connect instance | Implemented | `InstanceController::start` -> `POST /instances/:code/start` -> `startInstance()` |
| QR authentication | Implemented | `connection.update` (`qr`) -> `QRCode.toDataURL` -> `GET /instances/:code/status` / `v1/.../qr` |
| Pairing code | **Missing** | No `requestPairingCode` call in `wa-engine/server.js` |
| Connection status | Implemented | `getSessionState` + `notifyLaravel` (`stateChanged`) |
| Disconnect / Logout | Implemented | `POST /instances/:code/logout` calls `sock.logout()` / `sock.end()`, clears `./sessions/<code>` |
| Delete instance | Implemented (xoftapi) | `InstanceController::destroy` calls `logoutInstance` then deletes DB row |
| Restore saved session | Implemented (Needs redesign) | `restoreExistingSessions()` scans `./sessions/` on boot; filesystem-only |
| Reconnect after network failure | Partially implemented | Fixed `3000ms` `setTimeout` in `server.js`; no exponential backoff, max retries, or jitter |
| Send text | Implemented | `POST /instances/:code/send` -> `{ text: message }` |
| Send image | Implemented | `buildWhatsAppPayload` checks `resolvedMime.startsWith('image/')` -> `{ image: buffer, mimetype, caption }` |
| Send document | Implemented | `buildWhatsAppPayload` fallback -> `{ document: buffer, mimetype, fileName, caption }` |
| Send video | **Missing** | Non-image MIME types are sent as `document` |
| Send audio | **Missing** | Non-image MIME types are sent as `document` |
| Send location / contact | **Missing** | Not present in `buildWhatsAppPayload` |
| Send buttons / lists | **Missing** | Not present in `buildWhatsAppPayload` |
| Receive inbound messages | **Missing** | No `messages.upsert` listener in `wa-engine/server.js` |
| Receive media | **Missing** | No `downloadMediaMessage` or R2 upload in `wa-engine` |
| Message ACK / status updates | **Missing** | No `messages.update` or `message-receipt.update` listeners |
| Group messages | Partially implemented | `server.js` line 271 preserves `@g.us` JIDs on send; no inbound group handling or `groups.update` |
| Message history | Partially implemented (xoftapi) | Outbound `MessageLog` only; no inbound or Baileys `messaging-history.set` |
| Queue and pacing | Implemented (Needs redesign) | `xoftapi` uses Laravel `Cache::lock` + `SendWhatsAppMessageJob` with 5–15s delay; needs BullMQ in NestJS Worker |
| Daily usage limits | Implemented (Needs redesign) | `xoftapi` uses Laravel `Cache::increment` (`daily_limit`); needs PostgreSQL `UsageRecord` + Redis |
| Webhook notifications | Partially implemented (Needs redesign) | `ForwardWebhookJob` exists in `xoftapi` but is never dispatched; `wa-engine` only posts `stateChanged` internally |
