# Multi-Tenant Integration Design

## 1. Entity Ownership & Isolation Model

Every WhatsApp resource is strictly owned by a single `Tenant`:

- **`User` + `Tenant` + `TenantMembership`:** API dashboard requests pass `JwtAuthGuard` -> `RateLimitGuard` -> `TenantGuard` -> `RolesGuard`. `TenantGuard` resolves `tenant.tenantId` from the database membership record.
- **`WhatsappInstance`:** Always created with `tenantId = tenant.tenantId`. All instance queries/mutations filter by `{ id, tenantId, deletedAt: null }`.
- **`WhatsappAuthState`:** Scoped by `instanceId` (FK -> `WhatsappInstance.id`, `onDelete: Cascade`). Only accessed by the Worker runtime after verifying the `WhatsappInstance` is active and non-deleted.
- **`Message` & `MessageStatusHistory`:** Enforced at PostgreSQL level by composite FKs `(tenantId, instanceId) -> WhatsappInstance(tenantId, id)` and `(tenantId, messageId) -> Message(tenantId, id)`, plus `@@unique([instanceId, idempotencyKey])` and `@@unique([instanceId, direction, externalMessageId])`.
- **`UsageRecord`:** Enforced by composite FK `(tenantId, instanceId) -> WhatsappInstance(tenantId, id)` and `@@unique([instanceId, usageDate])`.
- **`AuditLog`:** Records `tenantId`, `actorUserId` (or `API_TOKEN`), `action`, and `entityId` for instance creation, QR/auth state changes, logout, and deletion.

---

## 2. Socket Lifecycle & Event Routing

1. **Instance Creation (API):** Creates `WhatsappInstance` (`NOT_AUTHORIZED`) + `AuditLog` in a Prisma transaction.
2. **Connect / Start (API -> BullMQ -> Worker):**
   - API verifies `tenantId` + role (`OWNER`/`ADMIN`), enqueues `wa:control` job `{ tenantId, instanceId, action: 'start' }`.
   - Worker acquires Redis lock `wa:lock:instance:<instanceId>`, loads encrypted `WhatsappAuthState` for `instanceId`, initializes `makeWASocket`, and updates `WhatsappInstance.status` (`CONNECTING` -> `QR` -> `AUTHORIZED`).
   - QR code Data URL is stored in short-lived Redis key `wa:qr:<tenantId>:<instanceId>` (TTL ~60s) so API status polling only returns it to authenticated members of `tenantId`.
3. **Outbound Messaging (API/Gateway -> BullMQ -> Worker):**
   - API inserts `Message` (`QUEUED`, `OUTBOUND`) + `MessageStatusHistory` in PostgreSQL, checks daily limit against `UsageRecord`, and enqueues BullMQ `wa:send` job with `{ tenantId, instanceId, messageId }`.
   - Worker verifies `WhatsappInstance` belongs to `tenantId` and is `AUTHORIZED`, sends via the instance's `sock`, and updates `Message` (`SENT`, `externalMessageId`, `sentAt`) + `MessageStatusHistory` + `UsageRecord` in a transaction.
4. **Inbound Messages & ACKs (Worker -> PostgreSQL -> Webhook Queue):**
   - `messages.upsert` and `messages.update` handlers bind `tenantId` and `instanceId` from the socket's owning `WhatsappInstance` context.
   - Deduplicates inbound messages via `@@unique([instanceId, direction, externalMessageId])`.
   - Enqueues `WebhookDelivery` jobs scoped by `(tenantId, webhookId)` for matching active `Webhook` subscriptions.
