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
import { Public } from '../auth/decorators/public.decorator.js';
import { RateLimit } from '../rate-limit/rate-limit.decorator.js';
import { SendMediaMessageDto } from '../whatsapp/dto/send-media-message.dto.js';
import { SendMessageDto } from '../whatsapp/dto/send-message.dto.js';
import { WhatsAppInstanceService } from '../whatsapp/whatsapp-instance.service.js';
import { WhatsAppMessageService } from '../whatsapp/whatsapp-message.service.js';
import {
  AuthenticatedApiToken,
  CurrentApiToken,
} from './decorators/current-api-token.decorator.js';
import { ApiTokenGuard, assertTokenScope } from './guards/api-token.guard.js';

@Public()
@Controller('v1/instances/:instanceId')
@UseGuards(ApiTokenGuard)
@RateLimit({
  category: 'gateway_api',
  scope: 'ip_or_user',
  defaultLimit: 60,
  defaultWindowSeconds: 60,
})
export class GatewayController {
  constructor(
    private readonly instanceService: WhatsAppInstanceService,
    private readonly messageService: WhatsAppMessageService,
  ) {}

  @Get('state')
  async getState(
    @CurrentApiToken() token: AuthenticatedApiToken,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
  ) {
    assertTokenScope(token, 'instances:read');
    return this.instanceService.getInstance(token.tenantId, instanceId);
  }

  @HttpCode(HttpStatus.ACCEPTED)
  @Post('messages')
  async sendText(
    @CurrentApiToken() token: AuthenticatedApiToken,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Body() dto: SendMessageDto,
  ) {
    assertTokenScope(token, 'messages:send');
    return this.messageService.enqueueTextMessage(token.tenantId, instanceId, dto);
  }

  @HttpCode(HttpStatus.ACCEPTED)
  @Post('messages/media')
  async sendMedia(
    @CurrentApiToken() token: AuthenticatedApiToken,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Req() request: FastifyRequest,
    @Body() body?: SendMediaMessageDto,
  ) {
    assertTokenScope(token, 'messages:send');
    const reqAny = request as FastifyRequest & {
      isMultipart?: () => boolean;
      file?: () => Promise<{
        filename: string;
        mimetype: string;
        toBuffer: () => Promise<Buffer>;
        fields?: Record<string, unknown>;
      } | undefined>;
    };

    if (typeof reqAny.isMultipart === 'function' && reqAny.isMultipart()) {
      const data = await reqAny.file?.();
      if (!data) {
        throw new BadRequestException('Media file is required');
      }
      const buffer = await data.toBuffer();
      const readField = (key: string): string | undefined => {
        const raw = data.fields?.[key] as { value?: unknown } | Array<{ value?: unknown }> | undefined;
        const first = Array.isArray(raw) ? raw[0] : raw;
        return first && typeof first.value === 'string' ? first.value.trim() : undefined;
      };
      const to = readField('to');
      if (!to) {
        throw new BadRequestException('to field is required');
      }
      return this.messageService.enqueueMediaMessage(token.tenantId, instanceId, {
        to,
        caption: readField('caption'),
        idempotencyKey: readField('idempotencyKey'),
        buffer,
        mimeType: data.mimetype,
        fileName: data.filename,
      });
    }

    if (!body) {
      throw new BadRequestException('Media payload is required');
    }

    return this.messageService.enqueueMediaMessage(token.tenantId, instanceId, {
      to: body.to,
      caption: body.caption,
      idempotencyKey: body.idempotencyKey,
      mediaKey: body.mediaKey,
      fileBase64: body.fileBase64,
      mimeType: body.mimeType,
      fileName: body.fileName,
    });
  }

  @Get('messages')
  async listMessages(
    @CurrentApiToken() token: AuthenticatedApiToken,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Query('status') status?: MessageStatus,
    @Query('limit') limit?: string,
  ) {
    assertTokenScope(token, 'messages:read');
    const parsedLimit = limit ? Number(limit) : undefined;
    return this.messageService.listMessages(token.tenantId, instanceId, {
      status,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
    });
  }

  @Get('messages/:messageId')
  async getMessage(
    @CurrentApiToken() token: AuthenticatedApiToken,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
  ) {
    assertTokenScope(token, 'messages:read');
    return this.messageService.getMessage(token.tenantId, instanceId, messageId);
  }
}
