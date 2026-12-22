import { Module } from '@nestjs/common';
import { RolesGuard } from './guards/roles.guard.js';
import { TenantGuard } from './guards/tenant.guard.js';
import { InvitationsController } from './invitations.controller.js';
import { TenantsController } from './tenants.controller.js';
import { TenantsService } from './tenants.service.js';

@Module({
  controllers: [TenantsController, InvitationsController],
  providers: [TenantsService, TenantGuard, RolesGuard],
  exports: [TenantsService, TenantGuard, RolesGuard],
})
export class TenantsModule {}
