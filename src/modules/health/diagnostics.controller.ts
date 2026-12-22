import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { PrismaService } from '../../prisma/prisma.service.js';
import { AuthenticatedUser, CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { EmailOutboxService } from '../email/email-outbox.service.js';
import { RedisService } from '../redis/redis.service.js';
import { AuthenticatedTenant, CurrentTenant } from '../tenants/decorators/current-tenant.decorator.js';
import { Roles } from '../tenants/decorators/roles.decorator.js';
import { RolesGuard } from '../tenants/guards/roles.guard.js';
import { TenantGuard } from '../tenants/guards/tenant.guard.js';
import { MetricsService } from './metrics.service.js';
import { WorkerHeartbeatService } from './worker-heartbeat.service.js';

@Controller('diagnostics')
@UseGuards(TenantGuard, RolesGuard)
@Roles('OWNER', 'ADMIN')
export class DiagnosticsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly outboxService: EmailOutboxService,
    private readonly metricsService: MetricsService,
    private readonly heartbeatService: WorkerHeartbeatService,
  ) {}

  @Get('metrics')
  async getMetrics() {
    let dbOk = false;
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      dbOk = true;
    } catch {
      dbOk = false;
    }

    const [redis, outbox, worker] = await Promise.all([
      this.redisService.pingHealth(),
      this.outboxService.getMetrics(),
      dbOk ? this.heartbeatService.getHeartbeatSummary() : Promise.resolve(null),
    ]);

    return {
      timestamp: new Date().toISOString(),
      database: { ok: dbOk },
      redis: {
        ok: redis.ok,
        enabled: redis.enabled,
        status: redis.status,
      },
      outbox,
      worker,
      ...this.metricsService.getSnapshot(),
    };
  }

  @Get('email/dead-letters')
  async listDeadLetters() {
    const rows = await this.prisma.emailOutbox.findMany({
      where: { status: 'DEAD_LETTER' },
      orderBy: { updatedAt: 'desc' },
      take: 25,
      select: {
        id: true,
        templateName: true,
        attempts: true,
        maxAttempts: true,
        lastError: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    return {
      deadLetters: rows.map((r) => ({
        ...r,
        lastError: r.lastError?.slice(0, 200) ?? null,
      })),
    };
  }

  @HttpCode(HttpStatus.OK)
  @Post('email/dead-letters/:outboxId/requeue')
  async requeueDeadLetter(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('outboxId', ParseUUIDPipe) outboxId: string,
    @Req() request: FastifyRequest,
  ) {
    const requeued = await this.outboxService.requeueDeadLetter(outboxId);
    if (!requeued) {
      throw new NotFoundException('Dead-letter outbox record not found');
    }

    await this.prisma.auditLog.create({
      data: {
        tenantId: tenant.tenantId,
        actorUserId: user.userId,
        actorType: 'USER',
        action: 'email.outbox_requeued',
        entityType: 'EmailOutbox',
        entityId: outboxId,
        ipAddress: request.ip?.slice(0, 45),
      },
    });

    return { requeued: true, outboxId };
  }
}
