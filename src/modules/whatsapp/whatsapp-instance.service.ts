import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { InstanceStatus, Prisma } from '@prisma/client';
import type { Queue } from 'bullmq';
import { randomInt } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service.js';
import { RequestMeta } from '../auth/auth.service.js';
import { RedisService } from '../redis/redis.service.js';
import { ConnectInstanceDto } from './dto/connect-instance.dto.js';
import { CreateInstanceDto } from './dto/create-instance.dto.js';
import { UpdateInstanceDto } from './dto/update-instance.dto.js';
import { WhatsAppAuthStateService } from './whatsapp-auth-state.service.js';

export interface WhatsAppControlJobData {
  tenantId: string;
  instanceId: string;
  action: 'start' | 'disconnect' | 'logout';
  phoneNumber?: string;
}

const INSTANCE_SELECT = {
  id: true,
  tenantId: true,
  instanceCode: true,
  name: true,
  status: true,
  phoneNumber: true,
  dailyLimit: true,
  minDelaySec: true,
  maxDelaySec: true,
  lastConnectedAt: true,
  lastDisconnectedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

@Injectable()
export class WhatsAppInstanceService {
  private readonly logger = new Logger(WhatsAppInstanceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly authStateService: WhatsAppAuthStateService,
    @Optional() @InjectQueue('wa-control') private readonly controlQueue?: Queue,
  ) {}

  buildQrCacheKey(tenantId: string, instanceId: string): string {
    return `wa:qr:${tenantId}:${instanceId}`;
  }

  private generateInstanceCode(): string {
    return String(randomInt(1_000_000_000, 9_999_999_999));
  }

  private validateDelayBounds(minDelaySec: number, maxDelaySec: number): void {
    if (minDelaySec > maxDelaySec) {
      throw new BadRequestException('minDelaySec cannot be greater than maxDelaySec');
    }
  }

  async createInstance(
    tenantId: string,
    actorUserId: string,
    dto: CreateInstanceDto,
    meta: RequestMeta,
  ) {
    const minDelaySec = dto.minDelaySec ?? 5;
    const maxDelaySec = dto.maxDelaySec ?? 15;
    this.validateDelayBounds(minDelaySec, maxDelaySec);

    const name = dto.name.trim();
    const dailyLimit = dto.dailyLimit ?? 200;

    for (let attempt = 0; attempt < 5; attempt++) {
      const instanceCode = this.generateInstanceCode();
      try {
        const instance = await this.prisma.$transaction(async (tx) => {
          const created = await tx.whatsappInstance.create({
            data: {
              tenantId,
              instanceCode,
              name,
              dailyLimit,
              minDelaySec,
              maxDelaySec,
              status: 'NOT_AUTHORIZED',
            },
            select: INSTANCE_SELECT,
          });

          await tx.auditLog.create({
            data: {
              tenantId,
              actorUserId,
              actorType: 'USER',
              action: 'whatsapp.instance_created',
              entityType: 'WhatsappInstance',
              entityId: created.id,
              ipAddress: meta.ipAddress?.slice(0, 45),
              metadata: { instanceCode: created.instanceCode },
            },
          });

          return created;
        });

        return { instance };
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          continue;
        }
        throw err;
      }
    }

    throw new ConflictException('Unable to allocate unique instance code');
  }

  async listInstances(
    tenantId: string,
    filters?: { search?: string; status?: InstanceStatus },
  ) {
    const search = filters?.search?.trim();
    const where: Prisma.WhatsappInstanceWhereInput = {
      tenantId,
      deletedAt: null,
      ...(filters?.status ? { status: filters.status } : {}),
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' } },
              { instanceCode: { contains: search, mode: 'insensitive' } },
              { phoneNumber: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const instances = await this.prisma.whatsappInstance.findMany({
      where,
      select: INSTANCE_SELECT,
      orderBy: { createdAt: 'desc' },
    });

    return { instances };
  }

  async getInstance(tenantId: string, instanceId: string) {
    const instance = await this.prisma.whatsappInstance.findFirst({
      where: { id: instanceId, tenantId, deletedAt: null },
      select: INSTANCE_SELECT,
    });

    if (!instance) {
      throw new NotFoundException('WhatsApp instance not found');
    }

    return { instance };
  }

  async updateInstance(
    tenantId: string,
    instanceId: string,
    actorUserId: string,
    dto: UpdateInstanceDto,
    meta: RequestMeta,
  ) {
    const existing = await this.prisma.whatsappInstance.findFirst({
      where: { id: instanceId, tenantId, deletedAt: null },
      select: { id: true, minDelaySec: true, maxDelaySec: true },
    });

    if (!existing) {
      throw new NotFoundException('WhatsApp instance not found');
    }

    const nextMin = dto.minDelaySec ?? existing.minDelaySec;
    const nextMax = dto.maxDelaySec ?? existing.maxDelaySec;
    this.validateDelayBounds(nextMin, nextMax);

    const data: Prisma.WhatsappInstanceUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.dailyLimit !== undefined) data.dailyLimit = dto.dailyLimit;
    if (dto.minDelaySec !== undefined) data.minDelaySec = dto.minDelaySec;
    if (dto.maxDelaySec !== undefined) data.maxDelaySec = dto.maxDelaySec;

    if (Object.keys(data).length === 0) {
      throw new BadRequestException('At least one field must be provided');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const res = await tx.whatsappInstance.updateMany({
        where: { id: instanceId, tenantId, deletedAt: null },
        data,
      });
      if (res.count !== 1) {
        throw new NotFoundException('WhatsApp instance not found');
      }

      const instance = await tx.whatsappInstance.findFirst({
        where: { id: instanceId, tenantId, deletedAt: null },
        select: INSTANCE_SELECT,
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          actorType: 'USER',
          action: 'whatsapp.instance_updated',
          entityType: 'WhatsappInstance',
          entityId: instanceId,
          ipAddress: meta.ipAddress?.slice(0, 45),
          metadata: { updatedFields: Object.keys(data) },
        },
      });

      return instance;
    });

    return { instance: updated };
  }

  private async enqueueControlJob(data: WhatsAppControlJobData): Promise<{
    queued: boolean;
    queueUnavailable: boolean;
    error?: string;
  }> {
    const queueEnabled = this.redisService.isWhatsAppQueueEnabled();
    if (!queueEnabled || !this.controlQueue || !this.redisService.isReady()) {
      return {
        queued: false,
        queueUnavailable: true,
        error: queueEnabled ? 'Redis queue unavailable' : 'Worker queue disabled',
      };
    }

    try {
      await this.controlQueue.add(`wa-${data.action}`, data, {
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 200 },
      });
      return { queued: true, queueUnavailable: false };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to enqueue control job';
      this.logger.warn(`Failed to enqueue wa-control [${data.action}]: ${msg}`);
      return { queued: false, queueUnavailable: true, error: msg };
    }
  }

  async requestConnect(
    tenantId: string,
    instanceId: string,
    actorUserId: string,
    dto: ConnectInstanceDto,
    meta: RequestMeta,
  ) {
    const existing = await this.prisma.whatsappInstance.findFirst({
      where: { id: instanceId, tenantId, deletedAt: null },
      select: INSTANCE_SELECT,
    });

    if (!existing) {
      throw new NotFoundException('WhatsApp instance not found');
    }

    const queueRes = await this.enqueueControlJob({
      tenantId,
      instanceId,
      action: 'start',
      phoneNumber: dto.phoneNumber?.trim(),
    });

    const instance = await this.prisma.$transaction(async (tx) => {
      if (
        queueRes.queued &&
        (existing.status === 'NOT_AUTHORIZED' ||
          existing.status === 'DISCONNECTED' ||
          existing.status === 'LOGGED_OUT')
      ) {
        await tx.whatsappInstance.updateMany({
          where: { id: instanceId, tenantId, deletedAt: null },
          data: { status: 'CONNECTING' },
        });
      }

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          actorType: 'USER',
          action: 'whatsapp.instance_connect_requested',
          entityType: 'WhatsappInstance',
          entityId: instanceId,
          ipAddress: meta.ipAddress?.slice(0, 45),
          metadata: { queued: queueRes.queued, hasPhone: Boolean(dto.phoneNumber) },
        },
      });

      return tx.whatsappInstance.findFirst({
        where: { id: instanceId, tenantId, deletedAt: null },
        select: INSTANCE_SELECT,
      });
    });

    return {
      ...queueRes,
      instance,
    };
  }

  async getQrStatus(tenantId: string, instanceId: string) {
    const { instance } = await this.getInstance(tenantId, instanceId);

    let qr: string | null = null;
    let qrDataUrl: string | null = null;
    let pairingCode: string | null = null;
    let socketLockActive = false;

    const client = this.redisService.getClient();
    if (client && this.redisService.isReady()) {
      try {
        const [raw, lockExists] = await Promise.all([
          client.get(this.buildQrCacheKey(tenantId, instanceId)),
          client.exists(`wa:lock:instance:${instanceId}`),
        ]);
        socketLockActive = lockExists === 1;
        if (raw) {
          const parsed = JSON.parse(raw) as {
            qr?: string;
            qrDataUrl?: string;
            pairingCode?: string;
          };
          qr = parsed.qr ?? null;
          qrDataUrl = parsed.qrDataUrl ?? null;
          pairingCode = parsed.pairingCode ?? null;
        }
      } catch {
        // Ignore transient Redis cache read error
      }
    }

    const socketConnected = instance.status === 'AUTHORIZED' && socketLockActive;
    const connectionState =
      instance.status === 'AUTHORIZED'
        ? socketLockActive
          ? 'CONNECTED'
          : 'RECONNECTING'
        : instance.status;

    return {
      instanceId: instance.id,
      instanceCode: instance.instanceCode,
      status: instance.status,
      connectionState,
      socketConnected,
      phoneNumber: instance.phoneNumber,
      qr,
      qrDataUrl,
      pairingCode,
    };
  }

  async requestDisconnect(
    tenantId: string,
    instanceId: string,
    actorUserId: string,
    meta: RequestMeta,
  ) {
    await this.getInstance(tenantId, instanceId);
    const queueRes = await this.enqueueControlJob({
      tenantId,
      instanceId,
      action: 'disconnect',
    });

    await this.prisma.auditLog.create({
      data: {
        tenantId,
        actorUserId,
        actorType: 'USER',
        action: 'whatsapp.instance_disconnect_requested',
        entityType: 'WhatsappInstance',
        entityId: instanceId,
        ipAddress: meta.ipAddress?.slice(0, 45),
        metadata: { queued: queueRes.queued },
      },
    });

    return queueRes;
  }

  async requestLogout(
    tenantId: string,
    instanceId: string,
    actorUserId: string,
    meta: RequestMeta,
  ) {
    await this.getInstance(tenantId, instanceId);
    const queueRes = await this.enqueueControlJob({
      tenantId,
      instanceId,
      action: 'logout',
    });

    if (!queueRes.queued) {
      await this.authStateService.clearAuthState(instanceId);
      await this.prisma.whatsappInstance.updateMany({
        where: { id: instanceId, tenantId, deletedAt: null },
        data: { status: 'LOGGED_OUT', phoneNumber: null, lastDisconnectedAt: new Date() },
      });
    }

    await this.prisma.auditLog.create({
      data: {
        tenantId,
        actorUserId,
        actorType: 'USER',
        action: 'whatsapp.instance_logout_requested',
        entityType: 'WhatsappInstance',
        entityId: instanceId,
        ipAddress: meta.ipAddress?.slice(0, 45),
        metadata: { queued: queueRes.queued },
      },
    });

    return { ...queueRes, status: 'LOGGED_OUT' };
  }

  async deleteInstance(
    tenantId: string,
    instanceId: string,
    actorUserId: string,
    meta: RequestMeta,
  ) {
    await this.getInstance(tenantId, instanceId);
    await this.enqueueControlJob({
      tenantId,
      instanceId,
      action: 'logout',
    });

    await this.authStateService.clearAuthState(instanceId);

    await this.prisma.$transaction(async (tx) => {
      const res = await tx.whatsappInstance.updateMany({
        where: { id: instanceId, tenantId, deletedAt: null },
        data: {
          deletedAt: new Date(),
          status: 'LOGGED_OUT',
          phoneNumber: null,
          lastDisconnectedAt: new Date(),
        },
      });
      if (res.count !== 1) {
        throw new NotFoundException('WhatsApp instance not found');
      }

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          actorType: 'USER',
          action: 'whatsapp.instance_deleted',
          entityType: 'WhatsappInstance',
          entityId: instanceId,
          ipAddress: meta.ipAddress?.slice(0, 45),
        },
      });
    });

    return { success: true };
  }
}
