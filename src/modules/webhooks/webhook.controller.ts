import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { AuthenticatedUser, CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { AuthenticatedTenant, CurrentTenant } from '../tenants/decorators/current-tenant.decorator.js';
import { Roles } from '../tenants/decorators/roles.decorator.js';
import { RolesGuard } from '../tenants/guards/roles.guard.js';
import { TenantGuard } from '../tenants/guards/tenant.guard.js';
import { CreateWebhookDto } from './dto/create-webhook.dto.js';
import { UpdateWebhookDto } from './dto/update-webhook.dto.js';
import { WebhookService } from './webhook.service.js';

@Controller('webhooks')
@UseGuards(TenantGuard, RolesGuard)
@Roles('OWNER', 'ADMIN')
export class WebhookController {
  constructor(private readonly webhookService: WebhookService) {}

  private extractMeta(request: FastifyRequest) {
    const ua = request.headers['user-agent'];
    return {
      userAgent: typeof ua === 'string' ? ua : undefined,
      ipAddress: request.ip,
    };
  }

  @Post()
  async create(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateWebhookDto,
    @Req() request: FastifyRequest,
  ) {
    return this.webhookService.createWebhook(
      tenant.tenantId,
      user.userId,
      dto,
      this.extractMeta(request),
    );
  }

  @Get()
  async list(@CurrentTenant() tenant: AuthenticatedTenant) {
    return this.webhookService.listWebhooks(tenant.tenantId);
  }

  @Get(':webhookId')
  async getOne(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @Param('webhookId', ParseUUIDPipe) webhookId: string,
  ) {
    return this.webhookService.getWebhook(tenant.tenantId, webhookId);
  }

  @Patch(':webhookId')
  async update(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('webhookId', ParseUUIDPipe) webhookId: string,
    @Body() dto: UpdateWebhookDto,
    @Req() request: FastifyRequest,
  ) {
    return this.webhookService.updateWebhook(
      tenant.tenantId,
      webhookId,
      user.userId,
      dto,
      this.extractMeta(request),
    );
  }

  @HttpCode(HttpStatus.OK)
  @Post(':webhookId/rotate-secret')
  async rotateSecret(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('webhookId', ParseUUIDPipe) webhookId: string,
    @Req() request: FastifyRequest,
  ) {
    return this.webhookService.rotateSecret(
      tenant.tenantId,
      webhookId,
      user.userId,
      this.extractMeta(request),
    );
  }

  @Delete(':webhookId')
  async remove(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('webhookId', ParseUUIDPipe) webhookId: string,
    @Req() request: FastifyRequest,
  ) {
    return this.webhookService.deleteWebhook(
      tenant.tenantId,
      webhookId,
      user.userId,
      this.extractMeta(request),
    );
  }

  @Get(':webhookId/deliveries')
  async deliveries(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @Param('webhookId', ParseUUIDPipe) webhookId: string,
    @Query('limit') limit?: string,
  ) {
    const parsedLimit = limit ? Number(limit) : 50;
    return this.webhookService.listDeliveries(
      tenant.tenantId,
      webhookId,
      Number.isFinite(parsedLimit) ? parsedLimit : 50,
    );
  }

  @HttpCode(HttpStatus.OK)
  @Post(':webhookId/deliveries/:deliveryId/retry')
  async retryDelivery(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('webhookId', ParseUUIDPipe) webhookId: string,
    @Param('deliveryId', ParseUUIDPipe) deliveryId: string,
    @Req() request: FastifyRequest,
  ) {
    return this.webhookService.retryDelivery(
      tenant.tenantId,
      webhookId,
      deliveryId,
      user.userId,
      this.extractMeta(request),
    );
  }
}
