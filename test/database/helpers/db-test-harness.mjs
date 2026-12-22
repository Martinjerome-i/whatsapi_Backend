import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';

export const prisma = new PrismaClient();

export function uid(prefix = 'test') {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export function randomInstanceCode() {
  const num = Math.floor(100000 + Math.random() * 900000);
  return `7100${num}`;
}

export function randomSha256Hex() {
  return `${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}`;
}

export class TestTracker {
  constructor() {
    this.appSettingKeys = [];
    this.auditLogIds = [];
    this.usageRecordIds = [];
    this.webhookDeliveryIds = [];
    this.webhookIds = [];
    this.messageStatusHistoryIds = [];
    this.messageIds = [];
    this.apiTokenIds = [];
    this.authStates = [];
    this.instanceIds = [];
    this.authSessionIds = [];
    this.membershipIds = [];
    this.tenantIds = [];
    this.userIds = [];
  }

  async cleanup() {
    const errors = [];
    const safeDelete = async (label, fn) => {
      try {
        await fn();
      } catch (err) {
        errors.push(`${label}: ${err.message}`);
      }
    };

    if (this.appSettingKeys.length) {
      await safeDelete('AppSetting', () =>
        prisma.appSetting.deleteMany({ where: { key: { in: this.appSettingKeys } } }),
      );
    }
    if (this.auditLogIds.length) {
      await safeDelete('AuditLog', () =>
        prisma.auditLog.deleteMany({ where: { id: { in: this.auditLogIds } } }),
      );
    }
    if (this.usageRecordIds.length) {
      await safeDelete('UsageRecord', () =>
        prisma.usageRecord.deleteMany({ where: { id: { in: this.usageRecordIds } } }),
      );
    }
    if (this.webhookDeliveryIds.length) {
      await safeDelete('WebhookDelivery', () =>
        prisma.webhookDelivery.deleteMany({ where: { id: { in: this.webhookDeliveryIds } } }),
      );
    }
    if (this.webhookIds.length) {
      await safeDelete('Webhook', () =>
        prisma.webhook.deleteMany({ where: { id: { in: this.webhookIds } } }),
      );
    }
    if (this.messageStatusHistoryIds.length) {
      await safeDelete('MessageStatusHistory', () =>
        prisma.messageStatusHistory.deleteMany({ where: { id: { in: this.messageStatusHistoryIds } } }),
      );
    }
    if (this.messageIds.length) {
      await safeDelete('Message', () =>
        prisma.message.deleteMany({ where: { id: { in: this.messageIds } } }),
      );
    }
    if (this.apiTokenIds.length) {
      await safeDelete('ApiToken', () =>
        prisma.apiToken.deleteMany({ where: { id: { in: this.apiTokenIds } } }),
      );
    }
    for (const st of this.authStates) {
      await safeDelete('WhatsappAuthState', () =>
        prisma.whatsappAuthState.deleteMany({
          where: { instanceId: st.instanceId, keyType: st.keyType, keyId: st.keyId },
        }),
      );
    }
    if (this.instanceIds.length) {
      await safeDelete('WhatsappInstance', () =>
        prisma.whatsappInstance.deleteMany({ where: { id: { in: this.instanceIds } } }),
      );
    }
    if (this.authSessionIds.length) {
      await safeDelete('AuthSession', () =>
        prisma.authSession.deleteMany({ where: { id: { in: this.authSessionIds } } }),
      );
    }
    if (this.membershipIds.length) {
      await safeDelete('TenantMembership', () =>
        prisma.tenantMembership.deleteMany({ where: { id: { in: this.membershipIds } } }),
      );
    }
    if (this.tenantIds.length) {
      await safeDelete('Tenant', () =>
        prisma.tenant.deleteMany({ where: { id: { in: this.tenantIds } } }),
      );
    }
    if (this.userIds.length) {
      await safeDelete('User', () =>
        prisma.user.deleteMany({ where: { id: { in: this.userIds } } }),
      );
    }

    if (errors.length) {
      throw new Error(`Cleanup encountered errors: ${errors.join('; ')}`);
    }
  }
}
