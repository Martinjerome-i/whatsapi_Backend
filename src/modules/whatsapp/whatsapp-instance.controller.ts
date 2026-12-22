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
import { InstanceStatus } from '@prisma/client';
import type { FastifyRequest } from 'fastify';
import { AuthenticatedUser, CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { AuthenticatedTenant, CurrentTenant } from '../tenants/decorators/current-tenant.decorator.js';
import { Roles } from '../tenants/decorators/roles.decorator.js';
import { RolesGuard } from '../tenants/guards/roles.guard.js';
import { TenantGuard } from '../tenants/guards/tenant.guard.js';
import { ConnectInstanceDto } from './dto/connect-instance.dto.js';
import { CreateInstanceDto } from './dto/create-instance.dto.js';
import { UpdateInstanceDto } from './dto/update-instance.dto.js';
import { WhatsAppInstanceService } from './whatsapp-instance.service.js';

@Controller('instances')
@UseGuards(TenantGuard, RolesGuard)
export class WhatsAppInstanceController {
  constructor(private readonly instanceService: WhatsAppInstanceService) {}

  private extractMeta(request: FastifyRequest) {
    const ua = request.headers['user-agent'];
    return {
      userAgent: typeof ua === 'string' ? ua : undefined,
      ipAddress: request.ip,
    };
  }

  @Get()
  async list(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @Query('search') search?: string,
    @Query('status') status?: InstanceStatus,
  ) {
    return this.instanceService.listInstances(tenant.tenantId, { search, status });
  }

  @Post()
  @Roles('OWNER', 'ADMIN')
  async create(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateInstanceDto,
    @Req() request: FastifyRequest,
  ) {
    return this.instanceService.createInstance(
      tenant.tenantId,
      user.userId,
      dto,
      this.extractMeta(request),
    );
  }

  @Get(':instanceId')
  async getOne(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
  ) {
    return this.instanceService.getInstance(tenant.tenantId, instanceId);
  }

  @Patch(':instanceId')
  @Roles('OWNER', 'ADMIN')
  async update(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Body() dto: UpdateInstanceDto,
    @Req() request: FastifyRequest,
  ) {
    return this.instanceService.updateInstance(
      tenant.tenantId,
      instanceId,
      user.userId,
      dto,
      this.extractMeta(request),
    );
  }

  @Delete(':instanceId')
  @Roles('OWNER', 'ADMIN')
  async remove(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Req() request: FastifyRequest,
  ) {
    return this.instanceService.deleteInstance(
      tenant.tenantId,
      instanceId,
      user.userId,
      this.extractMeta(request),
    );
  }

  @HttpCode(HttpStatus.OK)
  @Post(':instanceId/connect')
  @Roles('OWNER', 'ADMIN')
  async connect(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Body() dto: ConnectInstanceDto,
    @Req() request: FastifyRequest,
  ) {
    return this.instanceService.requestConnect(
      tenant.tenantId,
      instanceId,
      user.userId,
      dto,
      this.extractMeta(request),
    );
  }

  @Get(':instanceId/qr')
  async qrStatus(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
  ) {
    return this.instanceService.getQrStatus(tenant.tenantId, instanceId);
  }

  @HttpCode(HttpStatus.OK)
  @Post(':instanceId/disconnect')
  @Roles('OWNER', 'ADMIN')
  async disconnect(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Req() request: FastifyRequest,
  ) {
    return this.instanceService.requestDisconnect(
      tenant.tenantId,
      instanceId,
      user.userId,
      this.extractMeta(request),
    );
  }

  @HttpCode(HttpStatus.OK)
  @Post(':instanceId/logout')
  @Roles('OWNER', 'ADMIN')
  async logout(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('instanceId', ParseUUIDPipe) instanceId: string,
    @Req() request: FastifyRequest,
  ) {
    return this.instanceService.requestLogout(
      tenant.tenantId,
      instanceId,
      user.userId,
      this.extractMeta(request),
    );
  }
}
