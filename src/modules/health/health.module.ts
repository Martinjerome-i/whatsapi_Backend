import { Global, Module } from '@nestjs/common';
import { DiagnosticsController } from './diagnostics.controller.js';
import { HealthController } from './health.controller.js';
import { MetricsService } from './metrics.service.js';
import { WorkerHeartbeatService } from './worker-heartbeat.service.js';

@Global()
@Module({
  controllers: [HealthController, DiagnosticsController],
  providers: [MetricsService, WorkerHeartbeatService],
  exports: [MetricsService, WorkerHeartbeatService],
})
export class HealthModule {}
