import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { PrismaService } from '../../prisma/prisma.service.js';

export type WorkerRuntimeStatus = 'starting' | 'running' | 'stopping' | 'stopped';

export interface WorkerHeartbeatRecord {
  workerInstanceId: string;
  status: WorkerRuntimeStatus;
  startedAt: string;
  lastHeartbeatAt: string;
  lastSuccessAt: string | null;
  consecutiveFailures: number;
  uptimeSeconds: number;
  pid: number;
}

export interface EvaluatedWorkerHeartbeat extends WorkerHeartbeatRecord {
  ageMs: number;
  stale: boolean;
  healthy: boolean;
}

@Injectable()
export class WorkerHeartbeatService {
  private readonly logger = new Logger(WorkerHeartbeatService.name);
  readonly workerInstanceId: string;
  private readonly startedAt: string;
  private lastSuccessAt: string | null = null;
  private consecutiveFailures = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {
    const host = hostname().replace(/[^a-zA-Z0-9.-]/g, '').slice(0, 32) || 'worker';
    this.workerInstanceId = `${host}:${process.pid}:${randomUUID().slice(0, 8)}`;
    this.startedAt = new Date().toISOString();
  }

  getHeartbeatKey(): string {
    return `worker:heartbeat:${this.workerInstanceId}`;
  }

  getStaleThresholdMs(): number {
    return this.configService.get<number>('WORKER_HEARTBEAT_STALE_MS', 60000);
  }

  isHeartbeatRequired(): boolean {
    return Boolean(this.configService.get<boolean>('WORKER_HEARTBEAT_REQUIRED', false));
  }

  async recordHeartbeat(status: WorkerRuntimeStatus = 'running'): Promise<boolean> {
    const nowIso = new Date().toISOString();
    const payload: WorkerHeartbeatRecord = {
      workerInstanceId: this.workerInstanceId,
      status,
      startedAt: this.startedAt,
      lastHeartbeatAt: nowIso,
      lastSuccessAt: status === 'running' ? nowIso : this.lastSuccessAt,
      consecutiveFailures: this.consecutiveFailures,
      uptimeSeconds: Math.floor(process.uptime()),
      pid: process.pid,
    };

    try {
      await this.prisma.appSetting.upsert({
        where: { key: this.getHeartbeatKey() },
        update: { value: payload as object },
        create: {
          key: this.getHeartbeatKey(),
          value: payload as object,
          description: 'Background worker instance heartbeat',
        },
      });
      if (status === 'running') {
        this.lastSuccessAt = nowIso;
      }
      this.consecutiveFailures = 0;
      return true;
    } catch (err) {
      this.consecutiveFailures += 1;
      const msg = err instanceof Error ? err.message : 'Heartbeat write failed';
      this.logger.warn(
        `Worker heartbeat failed (consecutiveFailures=${this.consecutiveFailures}): ${msg}`,
      );
      return false;
    }
  }

  async getHeartbeatSummary(): Promise<{
    required: boolean;
    staleThresholdMs: number;
    healthyCount: number;
    staleCount: number;
    stoppedCount: number;
    latestAgeMs: number | null;
    instances: EvaluatedWorkerHeartbeat[];
  }> {
    const staleThresholdMs = this.getStaleThresholdMs();
    const required = this.isHeartbeatRequired();
    const nowMs = Date.now();

    const rows = await this.prisma.appSetting.findMany({
      where: { key: { startsWith: 'worker:heartbeat:' } },
      orderBy: { updatedAt: 'desc' },
      take: 20,
    });

    const instances: EvaluatedWorkerHeartbeat[] = [];
    for (const row of rows) {
      const val = row.value as Partial<WorkerHeartbeatRecord> | null;
      if (!val || typeof val.lastHeartbeatAt !== 'string') {
        continue;
      }
      const parsedTs = Date.parse(val.lastHeartbeatAt);
      const ageMs = Number.isFinite(parsedTs) ? Math.max(0, nowMs - parsedTs) : Number.MAX_SAFE_INTEGER;
      const status: WorkerRuntimeStatus = val.status ?? 'running';
      const stale = ageMs > staleThresholdMs;
      const healthy = status === 'running' && !stale;

      instances.push({
        workerInstanceId: val.workerInstanceId ?? row.key.replace('worker:heartbeat:', ''),
        status,
        startedAt: val.startedAt ?? row.updatedAt.toISOString(),
        lastHeartbeatAt: val.lastHeartbeatAt,
        lastSuccessAt: val.lastSuccessAt ?? null,
        consecutiveFailures: Number(val.consecutiveFailures ?? 0),
        uptimeSeconds: Number(val.uptimeSeconds ?? 0),
        pid: Number(val.pid ?? 0),
        ageMs,
        stale,
        healthy,
      });
    }

    const healthyCount = instances.filter((i) => i.healthy).length;
    const staleCount = instances.filter((i) => i.status === 'running' && i.stale).length;
    const stoppedCount = instances.filter((i) => i.status === 'stopped' || i.status === 'stopping').length;
    const latestAgeMs = instances.length > 0 ? Math.min(...instances.map((i) => i.ageMs)) : null;

    return {
      required,
      staleThresholdMs,
      healthyCount,
      staleCount,
      stoppedCount,
      latestAgeMs,
      instances,
    };
  }
}
