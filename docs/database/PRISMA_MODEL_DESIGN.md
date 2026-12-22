# Prisma Model Design Specification (Finalized)

All 14 models use PostgreSQL `@db.Uuid` primary keys (except `WhatsappAuthState` composite PK and `AppSetting` string key), explicit `createdAt`/`updatedAt` timestamps, and composite foreign keys where tenant consistency must be enforced at the database level.

---

## Enums
- `TenantPlanTier`: `FREE`, `STARTER`, `PRO`, `ENTERPRISE`
- `TenantStatus`: `ACTIVE`, `SUSPENDED`, `CANCELLED`
- `TenantRole`: `OWNER`, `ADMIN`, `MEMBER`
- `InstanceStatus`: `NOT_AUTHORIZED`, `CONNECTING`, `QR`, `AUTHORIZED`, `DISCONNECTED`, `LOGGED_OUT`
- `MessageDirection`: `OUTBOUND`, `INBOUND`
- `MessageType`: `TEXT`, `IMAGE`, `DOCUMENT`, `AUDIO`, `VIDEO`, `STICKER`, `OTHER`
- `MessageStatus`: `QUEUED`, `PROCESSING`, `SENT`, `DELIVERED`, `READ`, `FAILED`, `RECEIVED`
- `WebhookEvent`: `MESSAGE_RECEIVED`, `MESSAGE_SENT`, `MESSAGE_DELIVERED`, `MESSAGE_READ`, `MESSAGE_FAILED`, `INSTANCE_STATE_CHANGED`
- `WebhookDeliveryStatus`: `PENDING`, `SUCCESS`, `RETRYING`, `FAILED`
- `AuditActorType`: `USER`, `API_TOKEN`, `SYSTEM`

---

## A. User & Tenant Management

### 1. `User`
- **Purpose:** Global authenticated user account.
- **Fields:** `id (Uuid PK)`, `email (String @unique, normalized lowercase / @db.Citext)`, `passwordHash (String)`, `fullName (String)`, `emailVerifiedAt (DateTime?)`, `isActive (Boolean @default(true))`, `lastLoginAt (DateTime?)`, `createdAt`, `updatedAt`, `deletedAt (DateTime?)`.
- **Relationships:** 1:N `TenantMembership`, 1:N `AuthSession`, 1:N `ApiToken` (creator), 1:N `AuditLog` (actor).
- **Indexes:** `@@index([email])`.
- **Sensitive Data:** `passwordHash` (Argon2id); never returned in API responses.

### 2. `Tenant`
- **Purpose:** Customer workspace / organization boundary.
- **Fields:** `id (Uuid PK)`, `name (String)`, `slug (String @unique)`, `planTier (TenantPlanTier @default(FREE))`, `status (TenantStatus @default(ACTIVE))`, `createdAt`, `updatedAt`, `deletedAt (DateTime?)`.
- **Relationships:** 1:N `TenantMembership`, 1:N `WhatsappInstance`, 1:N `ApiToken`, 1:N `Message`, 1:N `Webhook`, 1:N `UsageRecord`, 1:N `AuditLog`.
- **Indexes:** `@@index([status])`.

### 3. `TenantMembership`
- **Purpose:** Many-to-many join between `User` and `Tenant` with role assignment.
- **Fields:** `id (Uuid PK)`, `tenantId (Uuid FK -> Tenant onDelete: Cascade)`, `userId (Uuid FK -> User onDelete: Cascade)`, `role (TenantRole @default(MEMBER))`, `createdAt`, `updatedAt`.
- **Unique Constraints:** `@@unique([tenantId, userId])`.
- **Indexes:** `@@index([userId])`, `@@index([tenantId, role])`.
- **Constraints:** Application transaction enforces that every `ACTIVE` tenant retains at least one `OWNER` (cannot demote or remove the last `OWNER`).
- **Permission Note:** `TenantRole` enum (`OWNER`, `ADMIN`, `MEMBER`) is sufficient; a separate `Permission` join table is omitted.

### 4. `AuthSession`
- **Purpose:** Refresh token session tracking with rotation and reuse detection.
- **Fields:** `id (Uuid PK)`, `userId (Uuid FK -> User onDelete: Cascade)`, `tokenFamilyId (Uuid)`, `refreshTokenHash (String @unique)`, `replacedBySessionId (Uuid?)`, `userAgent (String?)`, `ipAddress (String? @db.VarChar(45))`, `expiresAt (DateTime)`, `revokedAt (DateTime?)`, `createdAt`.
- **Indexes:** `@@index([userId, revokedAt])`, `@@index([tokenFamilyId])`, `@@index([expiresAt])`.

---

## B. WhatsApp Instance Management

### 5. `WhatsappInstance`
- **Purpose:** Represents a single linked WhatsApp device owned by a tenant.
- **Fields:** `id (Uuid PK)`, `tenantId (Uuid FK -> Tenant onDelete: Cascade)`, `instanceCode (String @db.VarChar(20) @unique)` (10-digit `7100xxxxxx`), `name (String)`, `status (InstanceStatus @default(NOT_AUTHORIZED))`, `phoneNumber (String? @db.VarChar(32))`, `dailyLimit (Int @default(200))`, `minDelaySec (Int @default(5))`, `maxDelaySec (Int @default(15))`, `metadata (Json?)`, `lastConnectedAt (DateTime?)`, `lastDisconnectedAt (DateTime?)`, `createdAt`, `updatedAt`, `deletedAt (DateTime?)`.
- **Unique Constraints:** `@@unique([tenantId, id])` (enables composite FK enforcement in child tables).
- **Indexes:** `@@index([tenantId, status])`, `@@index([tenantId, deletedAt])`.

---

## C. API Token Management

### 6. `ApiToken`
- **Purpose:** Scoped programmatic access tokens (Bearer auth).
- **Fields:** `id (Uuid PK)`, `tenantId (Uuid FK -> Tenant onDelete: Cascade)`, `instanceId (Uuid?)`, `createdByUserId (Uuid? FK -> User onDelete: SetNull)`, `name (String)`, `tokenPrefix (String @db.VarChar(16))`, `tokenHash (String @db.VarChar(64) @unique)`, `scopes (String[])`, `lastUsedAt (DateTime?)`, `expiresAt (DateTime?)`, `revokedAt (DateTime?)`, `createdAt`.
- **Composite Foreign Key:** `instance` relation uses `(tenantId, instanceId) REFERENCES WhatsappInstance(tenantId, id)` with `onDelete: Restrict` (PostgreSQL `MATCH SIMPLE` allows `instanceId = NULL` for tenant-wide tokens while guaranteeing non-null `instanceId` belongs to `tenantId`; `Restrict` avoids `SetNull` attempting to null `tenantId`).
- **Indexes:** `@@index([tenantId, revokedAt])`, `@@index([tenantId, instanceId])`.
- **Security Policy:** Raw token is shown **once** at creation; **only SHA-256 `tokenHash` + `tokenPrefix` are stored** (no `tokenEncrypted`).

---

## D. Messaging System

### 7. `Message`
- **Purpose:** Unified outbound and inbound message log with media, pacing, and deduplication metadata.
- **Fields:** `id (Uuid PK)`, `tenantId (Uuid)`, `instanceId (Uuid)`, `direction (MessageDirection)`, `remoteJid (String @db.VarChar(128))`, `remoteName (String?)`, `messageType (MessageType @default(TEXT))`, `body (String? @db.Text)`, `mediaUrl (String? @db.Text)`, `mediaKey (String?)` (Cloudflare R2 object key), `mediaName (String?)`, `mediaMime (String? @db.VarChar(128))`, `mediaSizeBytes (Int?)`, `status (MessageStatus)`, `externalMessageId (String? @db.VarChar(128))`, `idempotencyKey (String? @db.VarChar(128))`, `attempts (Int @default(0))`, `scheduledAt (DateTime?)`, `sentAt (DateTime?)`, `deliveredAt (DateTime?)`, `readAt (DateTime?)`, `receivedAt (DateTime?)`, `errorMessage (String? @db.Text)`, `metadata (Json?)`, `createdAt`, `updatedAt`.
- **Composite Foreign Key:** `(tenantId, instanceId) REFERENCES WhatsappInstance(tenantId, id)` with `onDelete: Cascade`.
- **Unique Constraints:**
  - `@@unique([tenantId, id])` (for `MessageStatusHistory` composite FK).
  - `@@unique([instanceId, idempotencyKey])` (outbound API deduplication; PostgreSQL treats `NULL` as distinct, allowing multiple rows without an `idempotencyKey`).
  - `@@unique([instanceId, direction, externalMessageId])` (inbound/outbound WhatsApp ID deduplication; `NULL` `externalMessageId` on queued outbound rows is permitted).
- **Indexes:** `@@index([tenantId, instanceId, createdAt(sort: Desc)])`, `@@index([tenantId, status, createdAt(sort: Desc)])`, `@@index([externalMessageId])`.

### 8. `MessageStatusHistory`
- **Purpose:** Append-only state transition log for debugging and delivery timelines.
- **Fields:** `id (Uuid PK)`, `tenantId (Uuid)`, `messageId (Uuid)`, `previousStatus (MessageStatus?)`, `newStatus (MessageStatus)`, `source (String @db.VarChar(32))` (`API`, `WORKER`, `WHATSAPP_ACK`), `errorMessage (String? @db.Text)`, `occurredAt (DateTime @default(now()))`.
- **Composite Foreign Key:** `(tenantId, messageId) REFERENCES Message(tenantId, id)` with `onDelete: Cascade`.
- **Indexes:** `@@index([messageId, occurredAt])`, `@@index([tenantId, occurredAt(sort: Desc)])`.

---

## E. Webhook System

### 9. `Webhook`
- **Purpose:** Customer webhook endpoints and event subscriptions.
- **Fields:** `id (Uuid PK)`, `tenantId (Uuid FK -> Tenant onDelete: Cascade)`, `instanceId (Uuid?)`, `name (String)`, `url (String)`, `secretEncrypted (String @db.Text)`, `events (WebhookEvent[])`, `isActive (Boolean @default(true))`, `createdAt`, `updatedAt`.
- **Unique Constraints:** `@@unique([tenantId, id])` (for `WebhookDelivery` composite FK).
- **Composite Foreign Key:** `(tenantId, instanceId) REFERENCES WhatsappInstance(tenantId, id)` with `onDelete: Restrict` (allows `instanceId = NULL` for tenant-wide webhooks).
- **Indexes:** `@@index([tenantId, isActive])`, `@@index([tenantId, instanceId, isActive])`.

### 10. `WebhookDelivery`
- **Purpose:** Delivery attempt log, retry state, and HTTP response metadata.
- **Fields:** `id (Uuid PK)`, `tenantId (Uuid)`, `webhookId (Uuid)`, `eventType (WebhookEvent)`, `idempotencyKey (String @db.VarChar(128))`, `payload (Json)`, `status (WebhookDeliveryStatus @default(PENDING))`, `httpStatus (Int?)`, `responseBody (String? @db.Text)`, `attemptCount (Int @default(0))`, `nextRetryAt (DateTime?)`, `errorMessage (String? @db.Text)`, `deliveredAt (DateTime?)`, `createdAt`.
- **Composite Foreign Key:** `(tenantId, webhookId) REFERENCES Webhook(tenantId, id)` with `onDelete: Cascade`.
- **Unique Constraints:** `@@unique([webhookId, idempotencyKey])`.
- **Indexes:** `@@index([tenantId, webhookId, createdAt(sort: Desc)])`, `@@index([status, nextRetryAt])`.

---

## F. WhatsApp Authentication State

### 11. `WhatsappAuthState`
- **Purpose:** Encrypted Baileys v7 `creds` and Signal `keys` (`pre-key`, `session`, `sender-key`, `app-state-sync-key`, `app-state-sync-version`, `lid-mapping`, `tctoken`, `device-list`, `identity-key`).
- **Fields:** `instanceId (Uuid FK -> WhatsappInstance onDelete: Cascade)`, `keyType (String @db.VarChar(64))`, `keyId (String @db.VarChar(128))`, `dataEncrypted (String @db.Text)`, `keyVersion (Int @default(1))`, `updatedAt (DateTime @updatedAt)`.
- **Primary Key:** `@@id([instanceId, keyType, keyId])`.
- **Indexes:** `@@index([instanceId, keyType])`.

---

## G. Queue & Usage Management

### 12. `UsageRecord`
- **Purpose:** Daily per-instance and per-tenant usage aggregation.
- **Fields:** `id (Uuid PK)`, `tenantId (Uuid)`, `instanceId (Uuid)`, `usageDate (DateTime @db.Date)`, `messagesSent (Int @default(0))`, `messagesFailed (Int @default(0))`, `messagesReceived (Int @default(0))`, `mediaBytes (BigInt @default(0))`, `updatedAt`.
- **Composite Foreign Key:** `(tenantId, instanceId) REFERENCES WhatsappInstance(tenantId, id)` with `onDelete: Cascade`.
- **Unique Constraints:** `@@unique([instanceId, usageDate])`.
- **Indexes:** `@@index([tenantId, usageDate])`.

---

## H. Audit & System Management

### 13. `AuditLog`
- **Purpose:** Immutable security and configuration audit trail.
- **Fields:** `id (Uuid PK)`, `tenantId (Uuid? FK -> Tenant onDelete: Cascade)`, `actorUserId (Uuid? FK -> User onDelete: SetNull)`, `actorType (AuditActorType)`, `action (String @db.VarChar(100))`, `entityType (String @db.VarChar(64))`, `entityId (String? @db.VarChar(64))`, `metadata (Json?)`, `ipAddress (String? @db.VarChar(45))`, `createdAt (DateTime @default(now()))`.
- **Indexes:** `@@index([tenantId, createdAt(sort: Desc)])`, `@@index([entityType, entityId])`.

### 14. `AppSetting`
- **Purpose:** Global platform configuration flags.
- **Fields:** `key (String @id @db.VarChar(100))`, `value (Json)`, `description (String?)`, `updatedAt (DateTime @updatedAt)`.
