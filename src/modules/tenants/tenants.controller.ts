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
  Req,
  UseGuards,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { AuthenticatedUser, CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { RateLimit } from '../rate-limit/rate-limit.decorator.js';
import { AuthenticatedTenant, CurrentTenant } from './decorators/current-tenant.decorator.js';
import { Roles } from './decorators/roles.decorator.js';
import { AddMemberDto } from './dto/add-member.dto.js';
import { CreateInvitationDto } from './dto/create-invitation.dto.js';
import { CreateTenantDto } from './dto/create-tenant.dto.js';
import { UpdateMemberRoleDto } from './dto/update-member-role.dto.js';
import { UpdateTenantDto } from './dto/update-tenant.dto.js';
import { RolesGuard } from './guards/roles.guard.js';
import { TenantGuard } from './guards/tenant.guard.js';
import { TenantsService } from './tenants.service.js';

@Controller('tenants')
export class TenantsController {
  constructor(private readonly tenantsService: TenantsService) {}

  private extractMeta(request: FastifyRequest) {
    const ua = request.headers['user-agent'];
    return {
      userAgent: typeof ua === 'string' ? ua : undefined,
      ipAddress: request.ip,
    };
  }

  @Post()
  @RateLimit({
    category: 'tenant_create',
    scope: 'user',
    defaultLimit: 10,
    defaultWindowSeconds: 60,
  })
  async createTenant(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateTenantDto,
    @Req() request: FastifyRequest,
  ) {
    return this.tenantsService.createTenant(user.userId, dto, this.extractMeta(request));
  }

  @Get()
  async listTenants(@CurrentUser() user: AuthenticatedUser) {
    return this.tenantsService.listTenants(user.userId);
  }

  @Get(':tenantId')
  @UseGuards(TenantGuard, RolesGuard)
  async getTenant(@CurrentTenant() tenant: AuthenticatedTenant) {
    return this.tenantsService.getTenant(tenant.tenantId, tenant.role);
  }

  @HttpCode(HttpStatus.OK)
  @Post(':tenantId/switch')
  @UseGuards(TenantGuard, RolesGuard)
  async switchTenant(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Req() request: FastifyRequest,
  ) {
    return this.tenantsService.switchTenant(
      tenant.tenantId,
      user.userId,
      tenant.role,
      this.extractMeta(request),
    );
  }

  @Patch(':tenantId')
  @UseGuards(TenantGuard, RolesGuard)
  @Roles('OWNER', 'ADMIN')
  async updateTenant(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateTenantDto,
    @Req() request: FastifyRequest,
  ) {
    return this.tenantsService.updateTenant(
      tenant.tenantId,
      user.userId,
      dto,
      this.extractMeta(request),
    );
  }

  @Get(':tenantId/members')
  @UseGuards(TenantGuard, RolesGuard)
  async listMembers(@CurrentTenant() tenant: AuthenticatedTenant) {
    return this.tenantsService.listMembers(tenant.tenantId);
  }

  @Post(':tenantId/members')
  @UseGuards(TenantGuard, RolesGuard)
  @Roles('OWNER', 'ADMIN')
  @RateLimit({
    category: 'tenant_members',
    scope: 'tenant',
    defaultLimit: 20,
    defaultWindowSeconds: 60,
  })
  async addMember(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: AddMemberDto,
    @Req() request: FastifyRequest,
  ) {
    return this.tenantsService.addMember(
      tenant.tenantId,
      user.userId,
      dto,
      this.extractMeta(request),
    );
  }

  @Patch(':tenantId/members/:membershipId')
  @UseGuards(TenantGuard, RolesGuard)
  @Roles('OWNER')
  @RateLimit({
    category: 'tenant_members',
    scope: 'tenant',
    defaultLimit: 20,
    defaultWindowSeconds: 60,
  })
  async updateMemberRole(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('membershipId', ParseUUIDPipe) membershipId: string,
    @Body() dto: UpdateMemberRoleDto,
    @Req() request: FastifyRequest,
  ) {
    return this.tenantsService.updateMemberRole(
      tenant.tenantId,
      membershipId,
      user.userId,
      dto,
      this.extractMeta(request),
    );
  }

  @Delete(':tenantId/members/:membershipId')
  @UseGuards(TenantGuard, RolesGuard)
  @RateLimit({
    category: 'tenant_members',
    scope: 'tenant',
    defaultLimit: 20,
    defaultWindowSeconds: 60,
  })
  async removeMember(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('membershipId', ParseUUIDPipe) membershipId: string,
    @Req() request: FastifyRequest,
  ) {
    return this.tenantsService.removeMember(
      tenant.tenantId,
      membershipId,
      user.userId,
      tenant.role,
      this.extractMeta(request),
    );
  }

  @Post(':tenantId/invitations')
  @UseGuards(TenantGuard, RolesGuard)
  @Roles('OWNER', 'ADMIN')
  @RateLimit({
    category: 'tenant_invitations',
    scope: 'tenant',
    limitEnvKey: 'INVITATION_LIMIT',
    windowEnvKey: 'INVITATION_WINDOW_SECONDS',
    defaultLimit: 10,
    defaultWindowSeconds: 60,
    sensitive: true,
  })
  async createInvitation(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateInvitationDto,
    @Req() request: FastifyRequest,
  ) {
    return this.tenantsService.createInvitation(
      tenant.tenantId,
      user.userId,
      dto,
      this.extractMeta(request),
    );
  }

  @Get(':tenantId/invitations')
  @UseGuards(TenantGuard, RolesGuard)
  @Roles('OWNER', 'ADMIN')
  async listInvitations(@CurrentTenant() tenant: AuthenticatedTenant) {
    return this.tenantsService.listInvitations(tenant.tenantId);
  }

  @HttpCode(HttpStatus.OK)
  @Post(':tenantId/invitations/:invitationId/revoke')
  @UseGuards(TenantGuard, RolesGuard)
  @Roles('OWNER', 'ADMIN')
  async revokeInvitation(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('invitationId', ParseUUIDPipe) invitationId: string,
    @Req() request: FastifyRequest,
  ) {
    return this.tenantsService.revokeInvitation(
      tenant.tenantId,
      invitationId,
      user.userId,
      this.extractMeta(request),
    );
  }
}
