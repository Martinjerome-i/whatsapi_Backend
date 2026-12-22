# Tenant Isolation Strategy (Finalized)

## 1. Core Principle
**Database-Enforced + Application-Enforced Tenant Isolation:** Every tenant-scoped resource carries an explicit `tenantId` (`UUID`) AND enforces parent-child tenant consistency at the PostgreSQL constraint layer using **composite foreign keys**. Application guards alone are never the sole line of defense.

---

## 2. Composite Foreign Key Strategy (PostgreSQL + Prisma)

To make cross-tenant linking mathematically impossible at the database level:

1. **Parent Unique Keys:**
   - `WhatsappInstance`: `@@unique([tenantId, id])`
   - `Message`: `@@unique([tenantId, id])`
   - `Webhook`: `@@unique([tenantId, id])`
2. **Enforced Child Composite Foreign Keys:**
   - `ApiToken(tenantId, instanceId)` → `REFERENCES WhatsappInstance(tenantId, id)` (`onDelete: Restrict`, nullable `instanceId` permitted by PostgreSQL `MATCH SIMPLE`).
   - `Webhook(tenantId, instanceId)` → `REFERENCES WhatsappInstance(tenantId, id)` (`onDelete: Restrict`, nullable `instanceId` permitted by PostgreSQL `MATCH SIMPLE`).
   - `Message(tenantId, instanceId)` → `REFERENCES WhatsappInstance(tenantId, id)` (`onDelete: Cascade`).
   - `MessageStatusHistory(tenantId, messageId)` → `REFERENCES Message(tenantId, id)` (`onDelete: Cascade`).
   - `UsageRecord(tenantId, instanceId)` → `REFERENCES WhatsappInstance(tenantId, id)` (`onDelete: Cascade`).
   - `WebhookDelivery(tenantId, webhookId)` → `REFERENCES Webhook(tenantId, id)` (`onDelete: Cascade`).

**Why `onDelete: Restrict` for nullable `instanceId` (`ApiToken`, `Webhook`):**
In PostgreSQL, `ON DELETE SET NULL` on a composite FK `(tenant_id, instance_id)` attempts to set *both* columns to `NULL`, which fails because `tenant_id` is `NOT NULL`. Using `onDelete: Restrict` prevents accidental orphan cascades; when soft-deleting an instance, the application explicitly revokes/nullifies `instanceId` or deactivates associated webhooks inside a transaction.

---

## 3. Application-Layer Enforcement

- **Dashboard Requests (`JwtAuthGuard` + `TenantGuard`):** Verify JWT → validate `TenantMembership(tenantId, userId)` → check `Tenant.status === 'ACTIVE'` → attach `{ userId, tenantId, role }`.
- **Public API Requests (`ApiTokenGuard`):** Hash Bearer token (`SHA-256`) → lookup `ApiToken` (`revokedAt IS NULL`, not expired) → bind `token.tenantId` and optional `token.instanceId`.
- **Repository Scoping:** Every service method requires `tenantId`. Never call `findUnique({ where: { id } })` on tenant resources; always use `findFirst({ where: { id, tenantId } })` or `findUnique({ where: { tenantId_id: { tenantId, id } } })`.
- **WebSocket Rooms & R2 Keys:** Socket.IO rooms use `tenant:${tenantId}` and `instance:${tenantId}:${instanceId}`. Cloudflare R2 keys are prefixed `tenants/${tenantId}/instances/${instanceId}/...`.

---

## 4. PostgreSQL Row-Level Security (RLS) Evaluation
- **Decision:** Keep RLS **optional / deferred for MVP**, while preserving strict composite FKs + repository scoping.
- **Reason:** The always-on WhatsApp Worker (`src/worker.ts`) and BullMQ processors operate across all tenants and require a bypass role, and Prisma connection pooling requires `SET LOCAL` inside an explicit `$transaction()` per request. Composite FKs + `tenantId_id` unique lookups provide deterministic isolation without pool-state complexity.
