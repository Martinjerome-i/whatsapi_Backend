import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { TenantPlanTier, TenantRole } from '@prisma/client';

export interface AuthenticatedTenant {
  tenantId: string;
  membershipId: string;
  role: TenantRole;
  planTier: TenantPlanTier;
}

export const CurrentTenant = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthenticatedTenant => {
    const request = ctx.switchToHttp().getRequest<{ tenant: AuthenticatedTenant }>();
    return request.tenant;
  },
);
