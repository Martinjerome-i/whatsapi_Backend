import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, TenantRole } from '@prisma/client';
import { createHash, randomBytes } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service.js';
import { RequestMeta } from '../auth/auth.service.js';
import { EmailService } from '../email/email.service.js';
import {
  renderInvitationAccepted,
  renderWorkspaceInvitation,
} from '../email/email.templates.js';
import { AcceptInvitationDto } from './dto/accept-invitation.dto.js';
import { AddMemberDto } from './dto/add-member.dto.js';
import { CreateInvitationDto } from './dto/create-invitation.dto.js';
import { CreateTenantDto } from './dto/create-tenant.dto.js';
import { UpdateMemberRoleDto } from './dto/update-member-role.dto.js';
import { UpdateTenantDto } from './dto/update-tenant.dto.js';

@Injectable()
export class TenantsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly configService: ConfigService,
  ) {}

  private generateSlug(name: string): string {
    const clean = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32);
    return `${clean || 'workspace'}-${randomBytes(4).toString('hex')}`;
  }

  private hashToken(rawToken: string): string {
    return createHash('sha256').update(rawToken).digest('hex');
  }

  async createTenant(userId: string, dto: CreateTenantDto, meta: RequestMeta) {
    const name = dto.name.trim();
    const slug = dto.slug ? dto.slug.trim().toLowerCase() : this.generateSlug(name);

    try {
      const result = await this.prisma.$transaction(async (tx) => {
        const tenant = await tx.tenant.create({
          data: {
            name,
            slug,
            planTier: 'FREE',
            status: 'ACTIVE',
          },
          select: {
            id: true,
            name: true,
            slug: true,
            status: true,
            planTier: true,
            createdAt: true,
          },
        });

        const membership = await tx.tenantMembership.create({
          data: {
            tenantId: tenant.id,
            userId,
            role: 'OWNER',
          },
        });

        await tx.auditLog.create({
          data: {
            tenantId: tenant.id,
            actorUserId: userId,
            actorType: 'USER',
            action: 'tenant.created',
            entityType: 'Tenant',
            entityId: tenant.id,
            ipAddress: meta.ipAddress?.slice(0, 45),
            metadata: { name, slug },
          },
        });

        return { tenant, membership };
      });

      return {
        tenant: {
          ...result.tenant,
          role: result.membership.role,
        },
      };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('Tenant slug is already in use');
      }
      throw error;
    }
  }

  async switchTenant(tenantId: string, userId: string, role: TenantRole, meta: RequestMeta) {
    const tenant = await this.prisma.tenant.findFirst({
      where: { id: tenantId, deletedAt: null, status: 'ACTIVE' },
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        planTier: true,
        createdAt: true,
      },
    });

    if (!tenant) {
      throw new NotFoundException('Tenant not found');
    }

    await this.prisma.auditLog.create({
      data: {
        tenantId,
        actorUserId: userId,
        actorType: 'USER',
        action: 'tenant.switched',
        entityType: 'Tenant',
        entityId: tenantId,
        ipAddress: meta.ipAddress?.slice(0, 45),
      },
    });

    return {
      activeTenant: {
        ...tenant,
        role,
      },
    };
  }

  async listTenants(userId: string) {
    const memberships = await this.prisma.tenantMembership.findMany({
      where: {
        userId,
        tenant: {
          deletedAt: null,
          status: 'ACTIVE',
        },
      },
      include: {
        tenant: {
          select: {
            id: true,
            name: true,
            slug: true,
            status: true,
            planTier: true,
            createdAt: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    return {
      tenants: memberships.map((m) => ({
        id: m.tenant.id,
        name: m.tenant.name,
        slug: m.tenant.slug,
        status: m.tenant.status,
        planTier: m.tenant.planTier,
        role: m.role,
        createdAt: m.tenant.createdAt,
      })),
    };
  }

  async getTenant(tenantId: string, role: TenantRole) {
    const tenant = await this.prisma.tenant.findFirst({
      where: { id: tenantId, deletedAt: null, status: 'ACTIVE' },
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        planTier: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (!tenant) {
      throw new NotFoundException('Tenant not found');
    }

    return { tenant: { ...tenant, role } };
  }

  async updateTenant(
    tenantId: string,
    actorUserId: string,
    dto: UpdateTenantDto,
    meta: RequestMeta,
  ) {
    const data: Prisma.TenantUpdateInput = {};
    if (dto.name !== undefined) {
      data.name = dto.name.trim();
    }
    if (dto.slug !== undefined) {
      data.slug = dto.slug.trim().toLowerCase();
    }

    if (Object.keys(data).length === 0) {
      throw new BadRequestException('At least one field (name or slug) must be provided');
    }

    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM "Tenant" WHERE id = ${tenantId}::uuid FOR UPDATE`;

        const existing = await tx.tenant.findFirst({
          where: { id: tenantId, deletedAt: null, status: 'ACTIVE' },
          select: { id: true },
        });
        if (!existing) {
          throw new ForbiddenException('Access to tenant is denied');
        }

        const tenant = await tx.tenant.update({
          where: { id: tenantId },
          data,
          select: {
            id: true,
            name: true,
            slug: true,
            status: true,
            planTier: true,
            createdAt: true,
            updatedAt: true,
          },
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            actorUserId,
            actorType: 'USER',
            action: 'tenant.updated',
            entityType: 'Tenant',
            entityId: tenantId,
            ipAddress: meta.ipAddress?.slice(0, 45),
            metadata: { updatedFields: Object.keys(data) },
          },
        });

        return tenant;
      });

      return { tenant: updated };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('Tenant slug is already in use');
      }
      throw error;
    }
  }

  async listMembers(tenantId: string) {
    const memberships = await this.prisma.tenantMembership.findMany({
      where: {
        tenantId,
        user: { deletedAt: null },
      },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            fullName: true,
            isActive: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    return {
      members: memberships.map((m) => ({
        id: m.id,
        userId: m.userId,
        role: m.role,
        createdAt: m.createdAt,
        user: m.user,
      })),
    };
  }

  async addMember(
    tenantId: string,
    actorUserId: string,
    dto: AddMemberDto,
    meta: RequestMeta,
  ) {
    const email = dto.email.trim().toLowerCase();
    const targetUser = await this.prisma.user.findFirst({
      where: { email, isActive: true, deletedAt: null },
      select: { id: true, email: true, fullName: true, isActive: true },
    });

    if (!targetUser) {
      throw new NotFoundException('Registered user not found');
    }

    try {
      const membership = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM "Tenant" WHERE id = ${tenantId}::uuid FOR UPDATE`;

        const activeTenant = await tx.tenant.findFirst({
          where: { id: tenantId, deletedAt: null, status: 'ACTIVE' },
          select: { id: true },
        });
        if (!activeTenant) {
          throw new ForbiddenException('Access to tenant is denied');
        }

        const created = await tx.tenantMembership.create({
          data: {
            tenantId,
            userId: targetUser.id,
            role: dto.role,
          },
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            actorUserId,
            actorType: 'USER',
            action: 'tenant.member_added',
            entityType: 'TenantMembership',
            entityId: created.id,
            ipAddress: meta.ipAddress?.slice(0, 45),
            metadata: { memberUserId: targetUser.id, role: dto.role },
          },
        });

        return created;
      });

      return {
        membership: {
          id: membership.id,
          userId: membership.userId,
          role: membership.role,
          createdAt: membership.createdAt,
          user: targetUser,
        },
      };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('User is already a member of this tenant');
      }
      throw error;
    }
  }

  async updateMemberRole(
    tenantId: string,
    membershipId: string,
    actorUserId: string,
    dto: UpdateMemberRoleDto,
    meta: RequestMeta,
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM "Tenant" WHERE id = ${tenantId}::uuid FOR UPDATE`;

      const target = await tx.tenantMembership.findFirst({
        where: { id: membershipId, tenantId },
      });

      if (!target) {
        throw new NotFoundException('Membership not found');
      }

      if (target.role === 'OWNER') {
        const ownerCount = await tx.tenantMembership.count({
          where: { tenantId, role: 'OWNER' },
        });
        if (ownerCount <= 1) {
          throw new ConflictException('Cannot demote the last active OWNER');
        }
      }

      const updated = await tx.tenantMembership.update({
        where: { id: target.id },
        data: { role: dto.role },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          actorType: 'USER',
          action: 'tenant.member_role_changed',
          entityType: 'TenantMembership',
          entityId: updated.id,
          ipAddress: meta.ipAddress?.slice(0, 45),
          metadata: { previousRole: target.role, newRole: dto.role },
        },
      });

      return {
        membership: {
          id: updated.id,
          userId: updated.userId,
          role: updated.role,
          updatedAt: updated.updatedAt,
        },
      };
    });
  }

  async removeMember(
    tenantId: string,
    membershipId: string,
    actorUserId: string,
    actorRole: TenantRole,
    meta: RequestMeta,
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM "Tenant" WHERE id = ${tenantId}::uuid FOR UPDATE`;

      const target = await tx.tenantMembership.findFirst({
        where: { id: membershipId, tenantId },
      });

      if (!target) {
        throw new NotFoundException('Membership not found');
      }

      const isSelfLeave = target.userId === actorUserId;

      if (!isSelfLeave) {
        if (actorRole === 'MEMBER') {
          throw new ForbiddenException('Insufficient permissions to remove members');
        }
        if (actorRole === 'ADMIN' && target.role !== 'MEMBER') {
          throw new ForbiddenException('ADMIN may only remove MEMBER users');
        }
      }

      if (target.role === 'OWNER') {
        const ownerCount = await tx.tenantMembership.count({
          where: { tenantId, role: 'OWNER' },
        });
        if (ownerCount <= 1) {
          throw new ConflictException('Cannot remove the last active OWNER');
        }
      }

      await tx.tenantMembership.delete({ where: { id: target.id } });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          actorType: 'USER',
          action: 'tenant.member_removed',
          entityType: 'TenantMembership',
          entityId: target.id,
          ipAddress: meta.ipAddress?.slice(0, 45),
          metadata: { removedUserId: target.userId, removedRole: target.role, isSelfLeave },
        },
      });

      return { success: true };
    });
  }

  async createInvitation(
    tenantId: string,
    actorUserId: string,
    dto: CreateInvitationDto,
    meta: RequestMeta,
  ) {
    const email = dto.email.trim().toLowerCase();
    const ttlSeconds = this.configService.get<number>('INVITATION_TOKEN_TTL', 604800);
    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = this.hashToken(rawToken);
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

    let invitationResult;
    try {
      invitationResult = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM "Tenant" WHERE id = ${tenantId}::uuid FOR UPDATE`;

        const tenant = await tx.tenant.findFirst({
          where: { id: tenantId, deletedAt: null, status: 'ACTIVE' },
          select: { id: true, name: true },
        });
        if (!tenant) {
          throw new NotFoundException('Tenant not found');
        }

        const existingMember = await tx.tenantMembership.findFirst({
          where: {
            tenantId,
            user: { email, deletedAt: null },
          },
        });

        if (existingMember) {
          throw new ConflictException('User is already a member of this workspace');
        }

        const inviter = await tx.user.findUnique({
          where: { id: actorUserId },
          select: { fullName: true },
        });

        // Expire any stale pending invitation past its expiresAt so a fresh one can be issued
        await tx.tenantInvitation.updateMany({
          where: {
            tenantId,
            email,
            status: 'PENDING',
            expiresAt: { lte: new Date() },
          },
          data: { status: 'EXPIRED' },
        });

        const invitation = await tx.tenantInvitation.create({
          data: {
            tenantId,
            invitedByUserId: actorUserId,
            email,
            role: dto.role,
            tokenHash,
            status: 'PENDING',
            expiresAt,
          },
          select: {
            id: true,
            tenantId: true,
            email: true,
            role: true,
            status: true,
            expiresAt: true,
            createdAt: true,
          },
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            actorUserId,
            actorType: 'USER',
            action: 'tenant.invitation_created',
            entityType: 'TenantInvitation',
            entityId: invitation.id,
            ipAddress: meta.ipAddress?.slice(0, 45),
            metadata: { role: dto.role },
          },
        });

        return { invitation, tenantName: tenant.name, inviterName: inviter?.fullName || 'A teammate' };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('A pending invitation already exists for this email');
      }
      throw error;
    }

    const appUrl = this.configService.get<string>('APP_PUBLIC_URL', 'http://localhost:3000');
    const acceptUrl = `${appUrl.replace(/\/$/, '')}/invitations/accept?token=${encodeURIComponent(rawToken)}`;
    const rendered = renderWorkspaceInvitation({
      inviterName: invitationResult.inviterName,
      workspaceName: invitationResult.tenantName,
      role: dto.role,
      acceptUrl,
      expiresDays: Math.max(1, Math.round(ttlSeconds / 86400)),
    });

    await this.emailService.enqueueOrSendAsync({
      to: email,
      ...rendered,
      templateName: 'workspace_invitation',
      dedupeKey: `invite:${invitationResult.invitation.id}`,
    });

    return { invitation: invitationResult.invitation };
  }

  async listInvitations(tenantId: string) {
    const invitations = await this.prisma.tenantInvitation.findMany({
      where: { tenantId },
      select: {
        id: true,
        email: true,
        role: true,
        status: true,
        expiresAt: true,
        acceptedAt: true,
        revokedAt: true,
        createdAt: true,
        invitedByUser: {
          select: { id: true, email: true, fullName: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return { invitations };
  }

  async revokeInvitation(
    tenantId: string,
    invitationId: string,
    actorUserId: string,
    meta: RequestMeta,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const invitation = await tx.tenantInvitation.findFirst({
        where: { id: invitationId, tenantId },
      });

      if (!invitation) {
        throw new NotFoundException('Invitation not found');
      }
      if (invitation.status !== 'PENDING') {
        throw new ConflictException(`Cannot revoke invitation with status ${invitation.status}`);
      }

      const updated = await tx.tenantInvitation.update({
        where: { id: invitation.id },
        data: { status: 'REVOKED', revokedAt: new Date() },
        select: {
          id: true,
          email: true,
          role: true,
          status: true,
          revokedAt: true,
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          actorType: 'USER',
          action: 'tenant.invitation_revoked',
          entityType: 'TenantInvitation',
          entityId: updated.id,
          ipAddress: meta.ipAddress?.slice(0, 45),
        },
      });

      return { invitation: updated };
    });
  }

  async acceptInvitation(
    userId: string,
    userEmail: string,
    dto: AcceptInvitationDto,
    meta: RequestMeta,
  ) {
    const tokenHash = this.hashToken(dto.token.trim());
    const now = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      const invitation = await tx.tenantInvitation.findUnique({
        where: { tokenHash },
        include: {
          tenant: { select: { id: true, name: true, slug: true, status: true, deletedAt: true } },
          invitedByUser: { select: { email: true } },
        },
      });

      if (!invitation) {
        throw new NotFoundException('Invalid invitation token');
      }

      if (invitation.email.toLowerCase() !== userEmail.trim().toLowerCase()) {
        throw new ForbiddenException('Invitation email does not match authenticated account');
      }

      if (invitation.status !== 'PENDING') {
        throw new ConflictException(`Invitation is ${invitation.status.toLowerCase()}`);
      }

      if (invitation.expiresAt <= now) {
        await tx.tenantInvitation.update({
          where: { id: invitation.id },
          data: { status: 'EXPIRED' },
        });
        throw new BadRequestException('Invitation has expired');
      }

      if (!invitation.tenant || invitation.tenant.deletedAt !== null || invitation.tenant.status !== 'ACTIVE') {
        throw new ForbiddenException('Target workspace is unavailable');
      }

      const existingMembership = await tx.tenantMembership.findUnique({
        where: {
          tenantId_userId: { tenantId: invitation.tenantId, userId },
        },
      });

      if (existingMembership) {
        throw new ConflictException('You are already a member of this workspace');
      }

      const claimed = await tx.tenantInvitation.updateMany({
        where: { id: invitation.id, status: 'PENDING', expiresAt: { gt: now } },
        data: { status: 'ACCEPTED', acceptedAt: now, acceptedByUserId: userId },
      });

      if (claimed.count !== 1) {
        throw new ConflictException('Invitation has already been processed');
      }

      const membership = await tx.tenantMembership.create({
        data: {
          tenantId: invitation.tenantId,
          userId,
          role: invitation.role,
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId: invitation.tenantId,
          actorUserId: userId,
          actorType: 'USER',
          action: 'tenant.invitation_accepted',
          entityType: 'TenantInvitation',
          entityId: invitation.id,
          ipAddress: meta.ipAddress?.slice(0, 45),
          metadata: { role: invitation.role },
        },
      });

      return {
        membership,
        tenant: invitation.tenant,
        inviterEmail: invitation.invitedByUser?.email,
      };
    });

    if (result.inviterEmail) {
      const rendered = renderInvitationAccepted({
        memberEmail: userEmail,
        workspaceName: result.tenant.name,
        role: result.membership.role,
      });
      await this.emailService.enqueueOrSendAsync({
        to: result.inviterEmail,
        ...rendered,
        templateName: 'invitation_accepted',
        dedupeKey: `invite-accepted:${result.membership.id}`,
      });
    }

    return {
      tenant: {
        id: result.tenant.id,
        name: result.tenant.name,
        slug: result.tenant.slug,
        role: result.membership.role,
      },
    };
  }
}
