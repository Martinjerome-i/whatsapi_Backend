import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseBoolPipe,
  ParseIntPipe,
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
import { CrmService } from './crm.service.js';
import { AssignTagsDto } from './dto/assign-tags.dto.js';
import { CreateContactDto } from './dto/create-contact.dto.js';
import { CreateFieldDto } from './dto/create-field.dto.js';
import { CreateTagDto } from './dto/create-tag.dto.js';
import { ReorderFieldsDto } from './dto/reorder-fields.dto.js';
import { UpdateContactDto } from './dto/update-contact.dto.js';
import { UpdateFieldDto } from './dto/update-field.dto.js';
import { UpdateTagDto } from './dto/update-tag.dto.js';

@Controller('crm')
@UseGuards(TenantGuard, RolesGuard)
export class CrmController {
  constructor(private readonly crmService: CrmService) {}

  private extractMeta(request: FastifyRequest) {
    const ua = request.headers['user-agent'];
    return {
      userAgent: typeof ua === 'string' ? ua : undefined,
      ipAddress: request.ip,
    };
  }

  // --- Dynamic Field Definitions ---

  @Get('fields')
  async listFields(@CurrentTenant() tenant: AuthenticatedTenant) {
    return this.crmService.listFields(tenant.tenantId);
  }

  @Post('fields')
  @Roles('OWNER', 'ADMIN')
  async createField(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateFieldDto,
    @Req() request: FastifyRequest,
  ) {
    return this.crmService.createField(tenant.tenantId, user.userId, dto, this.extractMeta(request));
  }

  @HttpCode(HttpStatus.OK)
  @Post('fields/reorder')
  @Roles('OWNER', 'ADMIN')
  async reorderFields(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ReorderFieldsDto,
    @Req() request: FastifyRequest,
  ) {
    return this.crmService.reorderFields(tenant.tenantId, user.userId, dto, this.extractMeta(request));
  }

  @Patch('fields/:fieldId')
  @Roles('OWNER', 'ADMIN')
  async updateField(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('fieldId', ParseUUIDPipe) fieldId: string,
    @Body() dto: UpdateFieldDto,
    @Req() request: FastifyRequest,
  ) {
    return this.crmService.updateField(
      tenant.tenantId,
      fieldId,
      user.userId,
      dto,
      this.extractMeta(request),
    );
  }

  @Delete('fields/:fieldId')
  @Roles('OWNER', 'ADMIN')
  async deleteField(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('fieldId', ParseUUIDPipe) fieldId: string,
    @Req() request: FastifyRequest,
  ) {
    return this.crmService.deleteField(tenant.tenantId, fieldId, user.userId, this.extractMeta(request));
  }

  // --- Contact Tags ---

  @Get('tags')
  async listTags(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @Query('includeArchived', new ParseBoolPipe({ optional: true })) includeArchived?: boolean,
  ) {
    return this.crmService.listTags(tenant.tenantId, Boolean(includeArchived));
  }

  @Post('tags')
  async createTag(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateTagDto,
    @Req() request: FastifyRequest,
  ) {
    return this.crmService.createTag(tenant.tenantId, user.userId, dto, this.extractMeta(request));
  }

  @Patch('tags/:tagId')
  async updateTag(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('tagId', ParseUUIDPipe) tagId: string,
    @Body() dto: UpdateTagDto,
    @Req() request: FastifyRequest,
  ) {
    return this.crmService.updateTag(
      tenant.tenantId,
      tagId,
      user.userId,
      dto,
      this.extractMeta(request),
    );
  }

  @HttpCode(HttpStatus.OK)
  @Post('tags/:tagId/archive')
  async archiveTag(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('tagId', ParseUUIDPipe) tagId: string,
    @Req() request: FastifyRequest,
  ) {
    return this.crmService.setTagArchived(tenant.tenantId, tagId, user.userId, true, this.extractMeta(request));
  }

  @HttpCode(HttpStatus.OK)
  @Post('tags/:tagId/unarchive')
  async unarchiveTag(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('tagId', ParseUUIDPipe) tagId: string,
    @Req() request: FastifyRequest,
  ) {
    return this.crmService.setTagArchived(tenant.tenantId, tagId, user.userId, false, this.extractMeta(request));
  }

  // --- Contacts ---

  @Get('contacts')
  async listContacts(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @Query('search') search?: string,
    @Query('tagId') tagId?: string,
    @Query('archived', new ParseBoolPipe({ optional: true })) archived?: boolean,
    @Query('sortBy') sortBy?: 'createdAt' | 'updatedAt' | 'name',
    @Query('sortOrder') sortOrder?: 'asc' | 'desc',
    @Query('page', new ParseIntPipe({ optional: true })) page?: number,
    @Query('limit', new ParseIntPipe({ optional: true })) limit?: number,
  ) {
    return this.crmService.listContacts(tenant.tenantId, {
      search,
      tagId,
      archived: Boolean(archived),
      sortBy,
      sortOrder,
      page,
      limit,
    });
  }

  @Post('contacts')
  async createContact(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateContactDto,
    @Req() request: FastifyRequest,
  ) {
    return this.crmService.createContact(tenant.tenantId, user.userId, dto, this.extractMeta(request));
  }

  @Get('contacts/:contactId')
  async getContact(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @Param('contactId', ParseUUIDPipe) contactId: string,
  ) {
    return this.crmService.getContact(tenant.tenantId, contactId);
  }

  @Patch('contacts/:contactId')
  async updateContact(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('contactId', ParseUUIDPipe) contactId: string,
    @Body() dto: UpdateContactDto,
    @Req() request: FastifyRequest,
  ) {
    return this.crmService.updateContact(
      tenant.tenantId,
      contactId,
      user.userId,
      dto,
      this.extractMeta(request),
    );
  }

  @HttpCode(HttpStatus.OK)
  @Post('contacts/:contactId/archive')
  async archiveContact(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('contactId', ParseUUIDPipe) contactId: string,
    @Req() request: FastifyRequest,
  ) {
    return this.crmService.setContactArchived(
      tenant.tenantId,
      contactId,
      user.userId,
      true,
      this.extractMeta(request),
    );
  }

  @HttpCode(HttpStatus.OK)
  @Post('contacts/:contactId/unarchive')
  async unarchiveContact(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('contactId', ParseUUIDPipe) contactId: string,
    @Req() request: FastifyRequest,
  ) {
    return this.crmService.setContactArchived(
      tenant.tenantId,
      contactId,
      user.userId,
      false,
      this.extractMeta(request),
    );
  }

  @HttpCode(HttpStatus.OK)
  @Post('contacts/:contactId/tags')
  async assignTags(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('contactId', ParseUUIDPipe) contactId: string,
    @Body() dto: AssignTagsDto,
    @Req() request: FastifyRequest,
  ) {
    return this.crmService.assignTags(
      tenant.tenantId,
      contactId,
      user.userId,
      dto.tagIds,
      this.extractMeta(request),
    );
  }

  @Delete('contacts/:contactId/tags/:tagId')
  async removeTag(
    @CurrentTenant() tenant: AuthenticatedTenant,
    @CurrentUser() user: AuthenticatedUser,
    @Param('contactId', ParseUUIDPipe) contactId: string,
    @Param('tagId', ParseUUIDPipe) tagId: string,
    @Req() request: FastifyRequest,
  ) {
    return this.crmService.removeTag(
      tenant.tenantId,
      contactId,
      tagId,
      user.userId,
      this.extractMeta(request),
    );
  }
}

