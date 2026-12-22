# Database Architecture — Multi-Tenant WhatsApp SaaS Platform (Finalized)

## 1. Overview & Architectural Goals

This document defines the target **PostgreSQL + Prisma ORM** database architecture for the multi-tenant Standalone WhatsApp API platform (`whatsapi_Backend`), replacing the single-tenant Laravel 12 MySQL schema (`xoftapi_cpanel_db.sql`) and local-disk Baileys session storage (`wa-engine/sessions/`).

### Core Objectives
1. **Strict Multi-Tenant Isolation:** Every tenant-owned resource (`WhatsappInstance`, `ApiToken`, `Message`, `MessageStatusHistory`, `Webhook`, `WebhookDelivery`, `UsageRecord`, `AuditLog`) is scoped to `tenantId` (`UUID`) and enforced via **PostgreSQL composite foreign keys** (`(tenantId, instanceId)` / `(tenantId, messageId)` / `(tenantId, webhookId)`).
2. **API / Worker Runtime Separation:** The Fastify HTTP API (`src/main.ts`) and the always-on Baileys WhatsApp Worker (`src/worker.ts`) share PostgreSQL as the source of truth while communicating asynchronously via Redis + BullMQ.
3. **Zero Ephemeral Session Loss:** Baileys v7 credentials and Signal protocol keys are encrypted at rest (AES-256-GCM) and persisted durably in PostgreSQL (`WhatsappAuthState`) via batched per-call `UPSERT`s, eliminating local filesystem dependencies on Render.
4. **High-Throughput Messaging & Pacing:** Preserve XoftAPI's anti-ban staggered pacing (`5–15s` delay, `daily_limit`, next-day rollover) using Redis atomic counters + BullMQ delayed jobs while recording durable state in PostgreSQL.

---

## 2. Reference System Analysis (Defects Addressed)

| Area | Legacy Reference (`xoftapi` / `wa-engine`) | Target PostgreSQL Architecture |
| :--- | :--- | :--- |
| **Tenancy** | `instances` has no `user_id` or `tenant_id`; global shared access. | `User` ↔ `TenantMembership` ↔ `Tenant` + composite FKs on all child tables. |
| **Auth & Tokens** | `instances.api_token` stored in plaintext `varchar(64)` and passed in URL path. | `ApiToken` stores SHA-256 `tokenHash` + `tokenPrefix` only; shown once on creation; Bearer auth. |
| **Messaging** | Separate `message_logs` and `incoming_messages`; schema drift (`media_*` columns missing in `xoftapi_cpanel_db.sql`). | Unified `Message` table (`OUTBOUND`/`INBOUND`) + `MessageStatusHistory` (`previousStatus` → `newStatus`). |
| **Session State** | `wa-engine` uses `useMultiFileAuthState('./sessions/<code>')` on local disk. | `WhatsappAuthState` stores AES-256-GCM encrypted Baileys creds/Signal keys in PostgreSQL. |
| **Webhooks** | `instances.webhook_url` & `ForwardWebhookJob` exist but are never wired or signed. | `Webhook` (encrypted secret, event list) + `WebhookDelivery` (retries, status, response metadata). |
| **Queue & Cache** | MySQL `jobs` and `cache` tables used for pacing locks and counters. | Offloaded to **Redis + BullMQ**; PostgreSQL stores durable `UsageRecord` aggregates. |

---

## 3. Key Design Decisions & Trade-offs

### 3.1 UUID Primary Keys
- **Decision:** Use **PostgreSQL native `UUID` (`@db.Uuid`)** for primary keys.
- **Rationale:** 16-byte native storage, strong indexing performance, zero collision risk across API/Worker runtimes, and non-enumerable IDs.

### 3.2 Unified `Message` Table + `MessageStatusHistory`
- **Decision:** **Unified `Message` table** (`OUTBOUND` | `INBOUND`) + append-only `MessageStatusHistory` (`previousStatus`, `newStatus`, `source`, `occurredAt`).
- **Rationale:** Unified conversation queries, shared media/R2 metadata, single-index cursor pagination `(tenantId, instanceId, createdAt DESC)`, and consistent deduplication.

### 3.3 PostgreSQL JSONB Usage
- **Decision:** Use `JsonB` selectively for semi-structured metadata (`WhatsappInstance.metadata`, `Message.metadata`, `WebhookDelivery.payload`, `AuditLog.metadata`, `AppSetting.value`), keeping all filterable/sortable fields as strongly typed indexed columns.

### 3.4 Soft Delete vs. Hard Delete & Retention
- **Decision:** **Soft delete (`deletedAt`) on `User`, `Tenant`, and `WhatsappInstance`**; hard delete/cascade on `AuthSession`, `WhatsappAuthState` (cleared immediately on logout), and retention-purged `WebhookDelivery` (30 days) / `MessageStatusHistory` (90 days).

### 3.5 Queue Storage vs. BullMQ
- **Decision:** **Do not duplicate BullMQ job queues in PostgreSQL.** BullMQ manages transient retries/delays in Redis; PostgreSQL `Message` tracks business state (`QUEUED` → `PROCESSING` → `SENT` → `DELIVERED` → `READ` / `FAILED`).

---

## 4. Infrastructure Recommendation

| Component | Local Development | Production Target |
| :--- | :--- | :--- |
| **PostgreSQL** | Docker (`postgres:16-alpine`) on `localhost:5432` | Managed PostgreSQL (Render / Neon / Supabase) with automated backups & SSL |
| **Redis** | Docker (`redis:7-alpine`) on `localhost:6379` | Managed Redis (Render Key Value / Upstash) with AOF persistence for BullMQ |
| **API Runtime** | `npm run start:dev` (`src/main.ts`) | Render Web Service (stateless, Fastify HTTP + Socket.IO) |
| **WhatsApp Worker** | `npm run worker:dev` (`src/worker.ts`) | Render Background Worker (**always-on, single replica** + Redis ownership lock) |
| **Media Storage** | Cloudflare R2 dev bucket | Cloudflare R2 (`tenants/<tenantId>/instances/<instanceId>/...`) |
