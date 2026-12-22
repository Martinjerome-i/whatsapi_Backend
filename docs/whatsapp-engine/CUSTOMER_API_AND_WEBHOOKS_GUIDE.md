# Customer API & Webhooks Guide

**Project:** `D:\GitHub\whatsappapi\whatsapi_Backend`

---

## 1. Customer API Authentication & Token Lifecycle

- **Manage Tokens (Workspace `OWNER` / `ADMIN` via JWT + `X-Tenant-Id`):**
  - `POST /api-tokens` — Create a tenant-wide or instance-scoped token (`wa_live_...`). The full token is returned **once**; only its SHA-256 hash and prefix are stored.
  - `GET /api-tokens` — List tokens (masked prefix, scopes, `lastUsedAt`, `expiresAt`, `revokedAt`).
  - `POST /api-tokens/:tokenId/revoke` — Immediately revoke a token (`AuditLog` recorded).

- **Gateway Endpoints (`/v1/instances/:instanceId/...` using `Authorization: Bearer wa_live_...`):**
  - `GET /v1/instances/:instanceId/state` (`instances:read`)
  - `POST /v1/instances/:instanceId/messages` (`messages:send`)
  - `POST /v1/instances/:instanceId/messages/media` (`messages:send`)
  - `GET /v1/instances/:instanceId/messages` (`messages:read`)
  - `GET /v1/instances/:instanceId/messages/:messageId` (`messages:read`)

### Example Request
```bash
curl -X POST https://api.example.com/v1/instances/<INSTANCE_ID>/messages \
  -H "Authorization: Bearer wa_live_your_token_here" \
  -H "Content-Type: application/json" \
  -d '{"to":"+919876543210","body":"Hello from WhatsAPI","idempotencyKey":"order-1001"}'
```

---

## 2. Webhook Management & Event Catalog

- **Manage Webhooks (Workspace `OWNER` / `ADMIN` via JWT + `X-Tenant-Id`):**
  - `POST /webhooks` (returns `signingSecret` once)
  - `GET /webhooks` / `GET /webhooks/:webhookId`
  - `PATCH /webhooks/:webhookId`
  - `POST /webhooks/:webhookId/rotate-secret` (returns rotated `signingSecret` once)
  - `DELETE /webhooks/:webhookId`
  - `GET /webhooks/:webhookId/deliveries`
  - `POST /webhooks/:webhookId/deliveries/:deliveryId/retry`

- **Supported `WebhookEvent` Values:**
  - `MESSAGE_RECEIVED`, `MESSAGE_SENT`, `MESSAGE_DELIVERED`, `MESSAGE_READ`, `MESSAGE_FAILED`, `INSTANCE_STATE_CHANGED`

---

## 3. Webhook Signature Verification

Every delivery includes:
- `X-WhatsAPI-Event`
- `X-WhatsAPI-Delivery-Id`
- `X-WhatsAPI-Timestamp` (Unix seconds)
- `X-WhatsAPI-Signature` (`sha256=<hex_hmac>`)

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function verifyWebhook(rawBody, timestampHeader, signatureHeader, signingSecret) {
  const expected = 'sha256=' + createHmac('sha256', signingSecret)
    .update(`${timestampHeader}.${rawBody}`)
    .digest('hex');
  return timingSafeEqual(Buffer.from(signatureHeader), Buffer.from(expected));
}
```

---

## 4. Security, SSRF Protection & Retry Policy

- Production requires `https://` destinations; localhost, private RFC1918/CGNAT/link-local IPs, metadata hosts, DNS rebinding to private IPs, and HTTP redirects (`3xx`) are blocked.
- Transient failures (`5xx`, `408`, `429`, network timeouts) retry up to `5` attempts with exponential backoff + jitter (`RETRYING`); permanent `4xx` or exhausted retries transition to `FAILED` (replayable via `/retry`).
