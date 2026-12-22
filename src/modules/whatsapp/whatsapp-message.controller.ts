import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { MessageStatus } from '@prisma/client';
import type { FastifyRequest } from 'fastify';
import { AuthenticatedTenant, CurrentTenant } from '../tenants/decorators/current-tenant.decorator.js';
import { RolesGuard } from '../tenants/guards/roles.guard.js';
import { TenantGuard } from '../tenants/guards/tenant.guard.js';
import { SendMediaMessageDto } from './dto/send-media-message.dto.js';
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

  @HttpCode(HttpStatus.ACCEPTED)
  @Post('media')
  async sendMedia(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Req() request: FastifyRequest,
    @Body() body?: SendMediaMessageDto,
  ) {
    const reqAny = request as FastifyRequest & {
      isMultipart?: () => boolean;
      file?: () => Promise<{
        filename: string;
        mimetype: string;
        toBuffer: () => Promise<Buffer>;
        fields?: Record<string, { value?: string } | undefined>;
      } | undefined>;
    };

    if (typeof reqAny.isMultipart === 'function' && reqAny.isMultipart()) {
      const data = await reqAny.file?.();
      if (!data) {
        throw new BadRequestException('Media file is required');
      }
      const buffer = await data.toBuffer();
      const readField = (key: string): string | undefined => {
        const raw = data.fields?.[key];
        const first = Array.isArray(raw) ? raw[0] : raw;
        if (first && 'value' in first && typeof first.value === 'string') {
          return first.value.trim();
        }
        return undefined;
      };
      const to = readField('to');
      const caption = readField('caption');
      const idempotencyKey = readField('idempotencyKey');
      if (!to) {
        throw new BadRequestException('to field is required');
      }

      return this.messageService.enqueueMediaMessage(tenant.tenantId, instanceId, {
        to,
        caption,
        idempotencyKey,
        buffer,
        mimeType: data.mimetype,
        fileName: data.filename,
      });
    }

    if (!body) {
      throw new BadRequestException('Media payload is required');
    }

    return this.messageService.enqueueMediaMessage(tenant.tenantId, instanceId, {
      to: body.to,
      caption: body.caption,
      idempotencyKey: body.idempotencyKey,
      mediaKey: body.mediaKey,
      fileBase64: body.fileBase64,
      mimeType: body.mimeType,
      fileName: body.fileName,
    });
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

  @Get(':messageId/media')
  async getMediaAccess(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
  ) {
    return this.messageService.getSignedMediaAccess(tenant.tenantId, instanceId, messageId);
  }
}
