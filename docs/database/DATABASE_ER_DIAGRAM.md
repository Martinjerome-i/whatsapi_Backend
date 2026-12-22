# Database Entity-Relationship Diagram

```mermaid
erDiagram
    User ||--o{ TenantMembership : "belongs to"
    Tenant ||--o{ TenantMembership : "has members"
    User ||--o{ AuthSession : "has sessions"

    Tenant ||--o{ WhatsappInstance : "owns"
    Tenant ||--o{ ApiToken : "scopes"
    Tenant ||--o{ Webhook : "configures"
    Tenant ||--o{ Message : "isolates"
    Tenant ||--o{ UsageRecord : "tracks"
    Tenant ||--o{ AuditLog : "records"

    WhatsappInstance ||--o{ ApiToken : "composite FK (tenantId, instanceId)"
    WhatsappInstance ||--o{ WhatsappAuthState : "persists Baileys state"
    WhatsappInstance ||--o{ Message : "composite FK (tenantId, instanceId)"
    WhatsappInstance ||--o{ Webhook : "composite FK (tenantId, instanceId)"
    WhatsappInstance ||--o{ UsageRecord : "composite FK (tenantId, instanceId)"

    Message ||--o{ MessageStatusHistory : "composite FK (tenantId, messageId)"
    Webhook ||--o{ WebhookDelivery : "composite FK (tenantId, webhookId)"
    User ||--o{ ApiToken : "created by"
    User ||--o{ AuditLog : "actor"

    User {
        uuid id PK
        string email UK
        string passwordHash
        string fullName
        datetime emailVerifiedAt
        boolean isActive
        datetime deletedAt
    }

    Tenant {
        uuid id PK
        string name
        string slug UK
        enum planTier
        enum status
        datetime deletedAt
    }

    TenantMembership {
        uuid id PK
        uuid tenantId FK
        uuid userId FK
        enum role
    }

    AuthSession {
        uuid id PK
        uuid userId FK
        uuid tokenFamilyId
        string refreshTokenHash UK
        datetime expiresAt
        datetime revokedAt
    }

    WhatsappInstance {
        uuid id PK
        uuid tenantId FK
        string instanceCode UK
        string name
        enum status
        string phoneNumber
        int dailyLimit
        int minDelaySec
        int maxDelaySec
        datetime deletedAt
    }

    ApiToken {
        uuid id PK
        uuid tenantId FK
        uuid instanceId FK
        uuid createdByUserId FK
        string name
        string tokenPrefix
        string tokenHash UK
        string[] scopes
        datetime lastUsedAt
        datetime expiresAt
        datetime revokedAt
    }

    WhatsappAuthState {
        uuid instanceId PK,FK
        string keyType PK
        string keyId PK
        text dataEncrypted
        int keyVersion
        datetime updatedAt
    }

    Message {
        uuid id PK
        uuid tenantId FK
        uuid instanceId FK
        enum direction
        string remoteJid
        enum messageType
        text body
        string mediaKey
        enum status
        string externalMessageId
        string idempotencyKey
        datetime scheduledAt
        datetime sentAt
        datetime receivedAt
    }

    MessageStatusHistory {
        uuid id PK
        uuid tenantId FK
        uuid messageId FK
        enum previousStatus
        enum newStatus
        string source
        datetime occurredAt
    }

    Webhook {
        uuid id PK
        uuid tenantId FK
        uuid instanceId FK
        string url
        text secretEncrypted
        enum[] events
        boolean isActive
    }

    WebhookDelivery {
        uuid id PK
        uuid tenantId FK
        uuid webhookId FK
        enum eventType
        string idempotencyKey
        jsonb payload
        enum status
        int httpStatus
        int attemptCount
        datetime nextRetryAt
    }

    UsageRecord {
        uuid id PK
        uuid tenantId FK
        uuid instanceId FK
        date usageDate
        int messagesSent
        int messagesFailed
        int messagesReceived
        bigint mediaBytes
    }

    AuditLog {
        uuid id PK
        uuid tenantId FK
        uuid actorUserId FK
        enum actorType
        string action
        string entityType
        string entityId
        jsonb metadata
        datetime createdAt
    }

    AppSetting {
        string key PK
        jsonb value
        datetime updatedAt
    }
```
