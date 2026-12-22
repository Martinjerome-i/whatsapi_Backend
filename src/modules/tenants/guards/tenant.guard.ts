import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { FastifyRequest } from 'fastify';
import { PrismaService } from '../../../prisma/prisma.service.js';
import { AuthenticatedUser } from '../../auth/decorators/current-user.decorator.js';
import { AuthenticatedTenant } from '../decorators/current-tenant.decorator.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class TenantGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<
      FastifyRequest & {
        user?: AuthenticatedUser;
        tenant?: AuthenticatedTenant;
        params?: Record<string, string | undefined>;
      }
    >();

    if (!request.user?.userId) {
      throw new UnauthorizedException('Authentication required');
    }

    const paramTenantId = request.params?.tenantId?.trim();
    const rawHeader = request.headers['x-tenant-id'];
    if (Array.isArray(rawHeader)) {
      throw new BadRequestException('Multiple X-Tenant-Id headers are not allowed');
    }
    const headerTenantId = typeof rawHeader === 'string' ? rawHeader.trim() : undefined;

    if (paramTenantId && headerTenantId && paramTenantId !== headerTenantId) {
      throw new BadRequestException('Tenant ID mismatch between route and X-Tenant-Id header');
    }

    const tenantId = paramTenantId || headerTenantId;
    if (!tenantId) {
      throw new BadRequestException('Tenant ID is required');
    }

    if (!UUID_REGEX.test(tenantId)) {
      throw new BadRequestException('Invalid Tenant ID format');
    }

    const membership = await this.prisma.tenantMembership.findUnique({
      where: {
        tenantId_userId: {
          tenantId,
          userId: request.user.userId,
        },
      },
      include: {
        tenant: {
          select: {
            id: true,
            status: true,
            planTier: true,
            deletedAt: true,
          },
        },
      },
    });

    if (
      !membership ||
      !membership.tenant ||
      membership.tenant.deletedAt !== null ||
      membership.tenant.status !== 'ACTIVE'
    ) {
      throw new ForbiddenException('Access to tenant is denied');
    }

    request.tenant = {
      tenantId: membership.tenant.id,
      membershipId: membership.id,
      role: membership.role,
      planTier: membership.tenant.planTier,
    };

    return true;
  }
}
