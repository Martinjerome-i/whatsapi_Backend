import { Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service.js';
import { RequestMeta } from '../auth/auth.service.js';
import { AuthenticatedApiToken } from './decorators/current-api-token.decorator.js';
import { ALLOWED_API_TOKEN_SCOPES, CreateApiTokenDto } from './dto/create-api-token.dto.js';

const TOKEN_SAFE_SELECT = {
  id: true,
  tenantId: true,
  instanceId: true,
  name: true,
  tokenPrefix: true,
  scopes: true,
  lastUsedAt: true,
  expiresAt: true,
  revokedAt: true,
  createdAt: true,
} as const;

@Injectable()
export class ApiTokenService {
  constructor(private readonly prisma: PrismaService) {}

  hashToken(rawToken: string): string {
    return createHash('sha256').update(rawToken).digest('hex');
  }

  async createToken(
    tenantId: string,
    actorUserId: string,
    dto: CreateApiTokenDto,
    meta: RequestMeta,
  ) {
    if (dto.instanceId) {
      const inst = await this.prisma.whatsappInstance.findFirst({
        where: { id: dto.instanceId, tenantId, deletedAt: null },
        select: { id: true },
      });
      if (!inst) {
        throw new NotFoundException('WhatsApp instance not found');
      }
    }

    const rawToken = `wa_live_${randomBytes(32).toString('base64url')}`;
    const tokenPrefix = rawToken.slice(0, 14);
    const tokenHash = this.hashToken(rawToken);
    const scopes = Array.from(new Set(dto.scopes ?? [...ALLOWED_API_TOKEN_SCOPES]));
    const expiresAt = dto.expiresInDays
      ? new Date(Date.now() + dto.expiresInDays * 86_400_000)
      : null;

    const apiToken = await this.prisma.$transaction(async (tx) => {
      const created = await tx.apiToken.create({
        data: {
          tenantId,
          instanceId: dto.instanceId ?? null,
          createdByUserId: actorUserId,
          name: dto.name.trim(),
          tokenPrefix,
          tokenHash,
          scopes,
          expiresAt,
        },
        select: TOKEN_SAFE_SELECT,
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          actorType: 'USER',
          action: 'api_token.created',
          entityType: 'ApiToken',
          entityId: created.id,
          ipAddress: meta.ipAddress?.slice(0, 45),
          metadata: { tokenPrefix, instanceId: created.instanceId, scopes },
        },
      });

      return created;
    });

    return {
      token: rawToken,
      apiToken,
    };
  }

  async listTokens(tenantId: string) {
    const tokens = await this.prisma.apiToken.findMany({
      where: { tenantId },
      select: TOKEN_SAFE_SELECT,
      orderBy: { createdAt: 'desc' },
    });
    return { tokens };
  }

  async revokeToken(
    tenantId: string,
    tokenId: string,
    actorUserId: string,
    meta: RequestMeta,
  ) {
    const existing = await this.prisma.apiToken.findFirst({
      where: { id: tokenId, tenantId },
      select: { id: true, revokedAt: true },
    });

    if (!existing) {
      throw new NotFoundException('API token not found');
    }

    if (existing.revokedAt !== null) {
      return { revoked: true, tokenId };
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.apiToken.updateMany({
        where: { id: tokenId, tenantId, revokedAt: null },
        data: { revokedAt: new Date() },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          actorType: 'USER',
          action: 'api_token.revoked',
          entityType: 'ApiToken',
          entityId: tokenId,
          ipAddress: meta.ipAddress?.slice(0, 45),
        },
      });
    });

    return { revoked: true, tokenId };
  }

  async validateBearerToken(
    rawToken: string,
    targetInstanceId?: string,
  ): Promise<AuthenticatedApiToken> {
    if (!rawToken.startsWith('wa_live_')) {
      throw new UnauthorizedException('Invalid API token format');
    }

    const tokenHash = this.hashToken(rawToken);
    const now = new Date();

    const record = await this.prisma.apiToken.findUnique({
      where: { tokenHash },
      include: {
        tenant: {
          select: { id: true, status: true, deletedAt: true },
        },
        instance: {
          select: { id: true, deletedAt: true },
        },
      },
    });

    if (
      !record ||
      record.revokedAt !== null ||
      (record.expiresAt !== null && record.expiresAt <= now) ||
      !record.tenant ||
      record.tenant.deletedAt !== null ||
      record.tenant.status !== 'ACTIVE'
    ) {
      throw new UnauthorizedException('Invalid, expired, or revoked API token');
    }

    if (record.instanceId) {
      if (!record.instance || record.instance.deletedAt !== null) {
        throw new UnauthorizedException('Scoped WhatsApp instance is unavailable');
      }
      if (targetInstanceId && record.instanceId !== targetInstanceId) {
        throw new UnauthorizedException('API token is not scoped to this instance');
      }
    }

    // Non-blocking lastUsedAt update
    void this.prisma.apiToken
      .updateMany({
        where: { id: record.id, tenantId: record.tenantId },
        data: { lastUsedAt: now },
      })
      .catch(() => {});

    return {
      tokenId: record.id,
      tenantId: record.tenantId,
      instanceId: record.instanceId,
      scopes: record.scopes,
    };
  }
}
