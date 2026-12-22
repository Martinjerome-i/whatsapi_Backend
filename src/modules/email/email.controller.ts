import { Controller, Get, UseGuards } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';
import { Roles } from '../tenants/decorators/roles.decorator.js';
import { RolesGuard } from '../tenants/guards/roles.guard.js';
import { TenantGuard } from '../tenants/guards/tenant.guard.js';
import { EmailOutboxService } from './email-outbox.service.js';
import { EmailService } from './email.service.js';

@Controller('email')
export class EmailController {
  constructor(
    private readonly emailService: EmailService,
    private readonly redisService: RedisService,
    private readonly outboxService: EmailOutboxService,
  ) {}

  @Get('health')
  @UseGuards(TenantGuard, RolesGuard)
  @Roles('OWNER', 'ADMIN')
  async health() {
    const [smtp, redis, outbox] = await Promise.all([
      this.emailService.verifyConnection(),
      this.redisService.pingHealth(),
      this.outboxService.getMetrics(),
    ]);

    return {
      ok: smtp.ok,
      smtp,
      redis,
      outbox,
    };
  }
}
