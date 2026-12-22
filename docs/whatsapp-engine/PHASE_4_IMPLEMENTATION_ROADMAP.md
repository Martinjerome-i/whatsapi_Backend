# Phase 4 Implementation Roadmap

Staged, reviewable subphases for migrating the WhatsApp engine into `D:\GitHub\whatsappapi\whatsapi_Backend`:

## Phase 4.2 — Baileys Dependency, Crypto & `WhatsappAuthState` Adapter
- **Objective:** Install `@whiskeysockets/baileys` (`^7.2.3`) + `qrcode`, implement AES-256-GCM `WhatsappAuthStateService` with `BufferJSON` and `makeCacheableSignalKeyStore`.
- **Files:** `package.json`, `src/modules/whatsapp/whatsapp-auth-state.service.ts`, unit/DB tests.
- **Dependencies:** `SESSION_ENCRYPTION_KEY`, `PrismaService`.
- **Completion Criteria:** Encrypted auth-state round-trip passes against real PostgreSQL.

## Phase 4.3 — Instance Management API & Tenant-Scoped CRUD
- **Objective:** Implement `WhatsappInstance` CRUD, 10-digit `instanceCode` generation, `GET /instances`, `POST /instances`, `PATCH /instances/:id`, `DELETE /instances/:id`, and `AuditLog`.
- **Files:** `src/modules/whatsapp/whatsapp-instance.controller.ts`, `whatsapp-instance.service.ts`, DTOs, integration tests.
- **Dependencies:** `TenantGuard`, `RolesGuard`.
- **Completion Criteria:** Full multi-tenant isolation verified via HTTP + PostgreSQL tests.

## Phase 4.4 — Worker Socket Manager, Distributed Locking & QR/Connection Lifecycle
- **Objective:** Implement `WhatsAppInstanceLockService` (Redis lease), `WhatsAppSocketManager`, `WhatsAppControlProcessor`, QR caching in Redis, pairing code support, exponential backoff reconnect, session recovery on boot, and graceful `SIGTERM` shutdown.
- **Files:** `whatsapp-instance-lock.service.ts`, `whatsapp-socket.manager.ts`, `whatsapp-control.processor.ts`, `whatsapp-session-recovery.service.ts`, `src/worker.ts`.
- **Dependencies:** Phase 4.2, Phase 4.3, `RedisService`, `BullModule`.
- **Completion Criteria:** API never opens sockets; Worker acquires lock, connects/recovers, and shuts down cleanly.

## Phase 4.5 — Outbound Messaging, Pacing & Daily Usage Limits
- **Objective:** Implement `POST /instances/:id/messages`, `Message` + `MessageStatusHistory` creation, `UsageRecord` daily limit enforcement, BullMQ `wa:send` processor with `minDelaySec`..`maxDelaySec` pacing, and `idempotencyKey` deduplication.
- **Files:** `whatsapp-message.controller.ts`, `whatsapp-message.service.ts`, `whatsapp-send.processor.ts`, tests.
- **Dependencies:** Phase 4.4.
- **Completion Criteria:** Idempotent outbound queueing, pacing, and daily limit enforcement verified.

## Phase 4.6 — Inbound Messages, ACK Tracking & Media (Cloudflare R2)
- **Objective:** Implement `messages.upsert`, `messages.update`, `message-receipt.update` handlers, inbound deduplication, `MessageStatusHistory` updates, and Cloudflare R2 media upload/download.
- **Files:** `whatsapp-event.handler.ts`, `whatsapp-media.service.ts`, tests.
- **Dependencies:** Phase 4.5.
- **Completion Criteria:** Inbound text/media and ACK state transitions verified with mocked Baileys events and real PostgreSQL.

## Phase 4.7 — Customer Webhooks & API Token Gateway
- **Objective:** Implement `ApiToken` Bearer auth guard, `Webhook` CRUD + encrypted signing secrets, `WebhookDelivery` BullMQ worker with HMAC signatures and retries.
- **Files:** `src/modules/api-tokens/`, `src/modules/webhooks/`, tests.
- **Dependencies:** Phase 4.6.
- **Completion Criteria:** End-to-end API-token-authenticated messaging and signed webhook delivery verified.
