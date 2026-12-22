# WhatsApp Engine Target Architecture

## 1. Runtime Separation

- **API Runtime (`src/main.ts`):** Stateless HTTP server (Fastify). Owns REST endpoints for instances, QR/status polling, message enqueueing, message history, and API tokens. **Never** imports or opens Baileys sockets.
- **Worker Runtime (`src/worker.ts`, `IS_WORKER_RUNTIME=true`):** Stateful always-on process. Owns Baileys sockets, BullMQ processors (`wa:control`, `wa:send`, `wa:webhook`), `WhatsappAuthState` encryption/persistence, session recovery, and graceful socket shutdown.

---

## 2. Proposed NestJS Module Structure (`src/modules/whatsapp/`)

| Component | Responsibility | Runtime |
| :--- | :--- | :--- |
| `WhatsAppModule` | Conditionally registers `WhatsAppControlProcessor` & `WhatsAppSendProcessor` when `IS_WORKER_RUNTIME=true` | API + Worker |
| `WhatsAppInstanceController` | Tenant-scoped CRUD, start/connect, QR status, logout, delete (`TenantGuard`, `RolesGuard`) | API |
| `WhatsAppInstanceService` | `WhatsappInstance` DB operations, `AuditLog`, QR cache read, BullMQ job dispatch | API + Worker |
| `WhatsAppAuthStateService` | AES-256-GCM encryption/decryption + `BufferJSON` + Prisma `WhatsappAuthState` adapter | Worker |
| `WhatsAppInstanceLockService` | Redis lease lock (`wa:lock:instance:<instanceId>`) with TTL + renewal | Worker |
| `WhatsAppSocketManager` | In-memory `Map<instanceId, ManagedSocket>` lifecycle, socket creation, graceful `end()` on shutdown | Worker |
| `WhatsAppEventHandler` | Handles `connection.update`, `creds.update`, `messages.upsert`, `messages.update`, `message-receipt.update` | Worker |
| `WhatsAppMessageService` | Outbound pacing, `Message` + `MessageStatusHistory` + `UsageRecord` updates | API + Worker |
| `WhatsAppMediaService` | Media download/upload validation (Cloudflare R2 integration in later subphase) | Worker |
| `WhatsAppSessionRecoveryService` | On Worker boot, restores `AUTHORIZED` / `CONNECTING` instances with distributed lock acquisition | Worker |

---

## 3. Infrastructure Responsibilities

- **PostgreSQL (Prisma):** Durable source of truth for `WhatsappInstance`, `WhatsappAuthState`, `Message`, `MessageStatusHistory`, `UsageRecord`, `Webhook`, `WebhookDelivery`, `AuditLog`.
- **Redis + BullMQ:** Command queue (`wa:control`), outbound message queue (`wa:send` with per-instance delay/pacing), webhook queue (`wa:webhook`), short-lived QR cache (`wa:qr:<tenantId>:<instanceId>`), and distributed instance lock (`wa:lock:instance:<instanceId>`).
