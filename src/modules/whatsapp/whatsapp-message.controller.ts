import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { MessageStatus } from '@prisma/client';
import { AuthenticatedTenant, CurrentTenant } from '../tenants/decorators/current-tenant.decorator.js';
import { RolesGuard } from '../tenants/guards/roles.guard.js';
import { TenantGuard } from '../tenants/guards/tenant.guard.js';
import { SendMessageDto } from './dto/send-message.dto.js';
import { WhatsAppMessageService } from './whatsapp-message.service.js';

@Controller('instances/:instanceId/messages')
@UseGuards(TenantGuard, RolesGuard)
export class WhatsAppMessageController {
  constructor(private readonly messageService: WhatsAppMessageService) {}

  @HttpCode(HttpStatus.ACCEPTED)
  @Post()
  async sendText(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Body() dto: SendMessageDto,
  ) {
    return this.messageService.enqueueTextMessage(tenant.tenantId, instanceId, dto);
  }

  @Get()
  async list(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Query('status') status?: MessageStatus,
    @Query('limit') limit?: string,
  ) {
    const parsedLimit = limit ? Number(limit) : undefined;
    return this.messageService.listMessages(tenant.tenantId, instanceId, {
      status,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
    });
  }

  @Get(':messageId')
  async getOne(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
  ) {
    return this.messageService.getMessage(tenant.tenantId, instanceId, messageId);
  }
}
