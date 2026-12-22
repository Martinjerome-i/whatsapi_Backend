import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { AuthenticatedUser, CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { AuthenticatedTenant, CurrentTenant } from '../tenants/decorators/current-tenant.decorator.js';
import { Roles } from '../tenants/decorators/roles.decorator.js';
import { RolesGuard } from '../tenants/guards/roles.guard.js';
import { TenantGuard } from '../tenants/guards/tenant.guard.js';
import { ApiTokenService } from './api-token.service.js';
import { CreateApiTokenDto } from './dto/create-api-token.dto.js';

@Controller('api-tokens')
@UseGuards(TenantGuard, RolesGuard)
@Roles('OWNER', 'ADMIN')
export class ApiTokenController {
  constructor(private readonly apiTokenService: ApiTokenService) {}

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
    @Body() dto: CreateApiTokenDto,
    @Req() request: FastifyRequest,
  ) {
    return this.apiTokenService.createToken(
      tenant.tenantId,
      user.userId,
      dto,
      this.extractMeta(request),
    );
  }

  @Get()
  async list(@CurrentTenant() tenant: AuthenticatedTenant) {
    return this.apiTokenService.listTokens(tenant.tenantId);
  }

  @HttpCode(HttpStatus.OK)
  @Post(':tokenId/revoke')
  async revoke(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('tokenId', ParseUUIDPipe) tokenId: string,
    @Req() request: FastifyRequest,
  ) {
    return this.apiTokenService.revokeToken(
      tenant.tenantId,
      tokenId,
      user.userId,
      this.extractMeta(request),
    );
  }
}
