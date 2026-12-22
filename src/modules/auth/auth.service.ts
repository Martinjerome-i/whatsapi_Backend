import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service.js';
import { EmailService } from '../email/email.service.js';
import {
  renderEmailVerification,
  renderPasswordChanged,
  renderPasswordReset,
} from '../email/email.templates.js';
import {
  LoginResponseDto,
  MeResponseDto,
  RefreshResponseDto,
  RegisterResponseDto,
  SafeUserDto,
  TenantSummaryDto,
} from './dto/auth-response.dto.js';
import { ChangePasswordDto } from './dto/change-password.dto.js';
import { ForgotPasswordDto } from './dto/forgot-password.dto.js';
import { LoginDto } from './dto/login.dto.js';
import { RegisterDto } from './dto/register.dto.js';
import { ResetPasswordDto } from './dto/reset-password.dto.js';
import { VerifyEmailDto } from './dto/verify-email.dto.js';
import { PasswordService } from './services/password.service.js';

export interface RequestMeta {
  userAgent?: string;
  ipAddress?: string;
}

const REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ACCESS_TTL_SECONDS = 15 * 60;

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwordService: PasswordService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly emailService: EmailService,
  ) {}

  private normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  private hashRefreshToken(rawToken: string): string {
    return createHash('sha256').update(rawToken).digest('hex');
  }

  private generateRefreshToken(): { rawToken: string; tokenHash: string } {
    const rawToken = randomBytes(48).toString('base64url');
    return { rawToken, tokenHash: this.hashRefreshToken(rawToken) };
  }

  private generateWorkspaceSlug(baseName: string): string {
    const clean = baseName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32);
    const suffix = randomBytes(4).toString('hex');
    return `${clean || 'workspace'}-${suffix}`;
  }

  private async signAccessToken(userId: string, sessionId: string): Promise<string> {
    return this.jwtService.signAsync(
      { sub: userId, sid: sessionId },
      {
        secret: this.configService.getOrThrow<string>('JWT_ACCESS_SECRET'),
        algorithm: 'HS256',
        expiresIn: ACCESS_TTL_SECONDS,
        issuer: this.configService.get<string>('JWT_ISSUER', 'whatsapi-backend'),
        audience: this.configService.get<string>('JWT_AUDIENCE', 'whatsapi-frontend'),
      },
    );
  }

  private toSafeUser(user: {
    id: string;
    email: string;
    fullName: string;
    emailVerifiedAt: Date | null;
    isActive: boolean;
    lastLoginAt: Date | null;
    createdAt: Date;
  }): SafeUserDto {
    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      emailVerifiedAt: user.emailVerifiedAt,
      isActive: user.isActive,
      lastLoginAt: user.lastLoginAt,
      createdAt: user.createdAt,
    };
  }

  async register(
    dto: RegisterDto,
    meta: RequestMeta,
  ): Promise<{ response: RegisterResponseDto; refreshToken: string }> {
    const email = this.normalizeEmail(dto.email);
    const fullName = dto.fullName.trim();
    const workspaceName = (dto.workspaceName?.trim() || `${fullName}'s Workspace`).slice(0, 80);
    const passwordHash = await this.passwordService.hash(dto.password);
    const { rawToken, tokenHash } = this.generateRefreshToken();
    const expiresAt = new Date(Date.now() + REFRESH_TTL_MS);

    try {
      const result = await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            email,
            passwordHash,
            fullName,
          },
        });

        const tenant = await tx.tenant.create({
          data: {
            name: workspaceName,
            slug: this.generateWorkspaceSlug(workspaceName),
            planTier: 'FREE',
            status: 'ACTIVE',
          },
        });

        const membership = await tx.tenantMembership.create({
          data: {
            tenantId: tenant.id,
            userId: user.id,
            role: 'OWNER',
          },
        });

        const session = await tx.authSession.create({
          data: {
            userId: user.id,
            tokenFamilyId: randomUUID(),
            refreshTokenHash: tokenHash,
            userAgent: meta.userAgent?.slice(0, 500),
            ipAddress: meta.ipAddress?.slice(0, 45),
            expiresAt,
          },
        });

        await tx.auditLog.create({
          data: {
            tenantId: tenant.id,
            actorUserId: user.id,
            actorType: 'USER',
            action: 'user.registered',
            entityType: 'User',
            entityId: user.id,
            ipAddress: meta.ipAddress?.slice(0, 45),
            metadata: { tenantId: tenant.id },
          },
        });

        return { user, tenant, membership, session };
      });

      const accessToken = await this.signAccessToken(result.user.id, result.session.id);

      // Issue verification token & dispatch verification email (non-blocking)
      const rawVerifyToken = randomBytes(32).toString('base64url');
      const verifyTtl = this.configService.get<number>('EMAIL_VERIFICATION_TOKEN_TTL', 86400);
      const verifyTokenRecord = await this.prisma.emailVerificationToken.create({
        data: {
          userId: result.user.id,
          email,
          tokenHash: this.hashRefreshToken(rawVerifyToken),
          expiresAt: new Date(Date.now() + verifyTtl * 1000),
        },
      });

      const appUrl = this.configService.get<string>('APP_PUBLIC_URL', 'http://localhost:3000');
      const verifyUrl = `${appUrl.replace(/\/$/, '')}/verify-email?token=${encodeURIComponent(rawVerifyToken)}`;
      const rendered = renderEmailVerification({
        fullName: result.user.fullName,
        verifyUrl,
        expiresHours: Math.max(1, Math.round(verifyTtl / 3600)),
      });

      await this.emailService.enqueueOrSendAsync({
        to: email,
        ...rendered,
        templateName: 'email_verification',
        dedupeKey: `verify:${verifyTokenRecord.id}`,
      });

      return {
        refreshToken: rawToken,
        response: {
          user: this.toSafeUser(result.user),
          tenant: {
            id: result.tenant.id,
            name: result.tenant.name,
            slug: result.tenant.slug,
            planTier: result.tenant.planTier,
            status: result.tenant.status,
            role: result.membership.role,
          },
          accessToken,
        },
      };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('An account with this email already exists');
      }
      throw error;
    }
  }

  async login(
    dto: LoginDto,
    meta: RequestMeta,
  ): Promise<{ response: LoginResponseDto; refreshToken: string }> {
    const email = this.normalizeEmail(dto.email);
    const user = await this.prisma.user.findFirst({
      where: { email, deletedAt: null },
      include: {
        memberships: {
          where: { tenant: { deletedAt: null, status: 'ACTIVE' } },
          include: { tenant: true },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    const validPassword = await this.passwordService.verify(user?.passwordHash, dto.password);
    if (!user || !user.isActive || !validPassword) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const { rawToken, tokenHash } = this.generateRefreshToken();
    const expiresAt = new Date(Date.now() + REFRESH_TTL_MS);

    const { updatedUser, session } = await this.prisma.$transaction(async (tx) => {
      const updatedUser = await tx.user.update({
        where: { id: user.id },
        data: { lastLoginAt: new Date() },
      });

      const session = await tx.authSession.create({
        data: {
          userId: user.id,
          tokenFamilyId: randomUUID(),
          refreshTokenHash: tokenHash,
          userAgent: meta.userAgent?.slice(0, 500),
          ipAddress: meta.ipAddress?.slice(0, 45),
          expiresAt,
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId: user.memberships[0]?.tenantId ?? null,
          actorUserId: user.id,
          actorType: 'USER',
          action: 'auth.login',
          entityType: 'AuthSession',
          entityId: session.id,
          ipAddress: meta.ipAddress?.slice(0, 45),
        },
      });

      return { updatedUser, session };
    });

    const accessToken = await this.signAccessToken(user.id, session.id);

    const tenants: TenantSummaryDto[] = user.memberships.map((m) => ({
      id: m.tenant.id,
      name: m.tenant.name,
      slug: m.tenant.slug,
      planTier: m.tenant.planTier,
      status: m.tenant.status,
      role: m.role,
    }));

    return {
      refreshToken: rawToken,
      response: {
        user: this.toSafeUser(updatedUser),
        tenants,
        accessToken,
      },
    };
  }

  async refresh(
    rawRefreshToken: string | undefined,
    meta: RequestMeta,
  ): Promise<{ response: RefreshResponseDto; refreshToken: string }> {
    if (!rawRefreshToken) {
      throw new UnauthorizedException('Missing refresh token');
    }

    const tokenHash = this.hashRefreshToken(rawRefreshToken);
    const session = await this.prisma.authSession.findUnique({
      where: { refreshTokenHash: tokenHash },
      include: {
        user: {
          select: {
            id: true,
            isActive: true,
            deletedAt: true,
          },
        },
      },
    });

    if (!session || !session.user || !session.user.isActive || session.user.deletedAt !== null) {
      throw new UnauthorizedException('Invalid or expired refresh session');
    }

    const now = new Date();

    // Reuse detection: previously rotated or revoked token presented again
    if (session.revokedAt !== null) {
      await this.prisma.$transaction(async (tx) => {
        const revoked = await tx.authSession.updateMany({
          where: { tokenFamilyId: session.tokenFamilyId, revokedAt: null },
          data: { revokedAt: now },
        });

        await tx.auditLog.create({
          data: {
            actorUserId: session.userId,
            actorType: 'USER',
            action: 'auth.refresh_reuse_detected',
            entityType: 'AuthSession',
            entityId: session.id,
            ipAddress: meta.ipAddress?.slice(0, 45),
            metadata: {
              tokenFamilyId: session.tokenFamilyId,
              revokedSessionsInFamily: revoked.count,
            },
          },
        });

        if (revoked.count > 0) {
          await tx.auditLog.create({
            data: {
              actorUserId: session.userId,
              actorType: 'SYSTEM',
              action: 'auth.token_family_revoked',
              entityType: 'AuthSession',
              entityId: session.tokenFamilyId,
              ipAddress: meta.ipAddress?.slice(0, 45),
              metadata: { revokedCount: revoked.count },
            },
          });
        }
      });

      throw new UnauthorizedException('Refresh token reuse detected');
    }

    if (session.expiresAt <= now) {
      throw new UnauthorizedException('Refresh session has expired');
    }

    const { rawToken: nextRawToken, tokenHash: nextTokenHash } = this.generateRefreshToken();
    const nextExpiresAt = new Date(Date.now() + REFRESH_TTL_MS);

    const nextSession = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.authSession.updateMany({
        where: {
          id: session.id,
          revokedAt: null,
          expiresAt: { gt: now },
        },
        data: { revokedAt: now },
      });

      if (claimed.count !== 1) {
        throw new UnauthorizedException('Refresh session already rotated or revoked');
      }

      const created = await tx.authSession.create({
        data: {
          userId: session.userId,
          tokenFamilyId: session.tokenFamilyId,
          refreshTokenHash: nextTokenHash,
          userAgent: meta.userAgent?.slice(0, 500) ?? session.userAgent,
          ipAddress: meta.ipAddress?.slice(0, 45) ?? session.ipAddress,
          expiresAt: nextExpiresAt,
        },
      });

      await tx.authSession.update({
        where: { id: session.id },
        data: { replacedBySessionId: created.id },
      });

      return created;
    });

    const accessToken = await this.signAccessToken(session.user.id, nextSession.id);
    return {
      refreshToken: nextRawToken,
      response: { accessToken },
    };
  }

  async logout(rawRefreshToken: string | undefined): Promise<{ success: boolean }> {
    if (rawRefreshToken) {
      const tokenHash = this.hashRefreshToken(rawRefreshToken);
      await this.prisma.authSession.updateMany({
        where: { refreshTokenHash: tokenHash, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    return { success: true };
  }

  async logoutAll(userId: string, meta: RequestMeta): Promise<{ revokedCount: number }> {
    const now = new Date();
    const res = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.authSession.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: now },
      });

      await tx.auditLog.create({
        data: {
          actorUserId: userId,
          actorType: 'USER',
          action: 'auth.logout_all',
          entityType: 'User',
          entityId: userId,
          ipAddress: meta.ipAddress?.slice(0, 45),
          metadata: { revokedCount: updated.count },
        },
      });

      return updated;
    });

    return { revokedCount: res.count };
  }

  async getMe(userId: string): Promise<MeResponseDto> {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, isActive: true, deletedAt: null },
      include: {
        memberships: {
          where: { tenant: { deletedAt: null, status: 'ACTIVE' } },
          include: { tenant: true },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!user) {
      throw new UnauthorizedException('User account is unavailable');
    }

    return {
      user: this.toSafeUser(user),
      tenants: user.memberships.map((m) => ({
        id: m.tenant.id,
        name: m.tenant.name,
        slug: m.tenant.slug,
        planTier: m.tenant.planTier,
        status: m.tenant.status,
        role: m.role,
      })),
    };
  }

  async changePassword(
    userId: string,
    currentSessionId: string,
    dto: ChangePasswordDto,
    meta: RequestMeta,
  ): Promise<{ success: boolean }> {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, isActive: true, deletedAt: null },
      select: { id: true, email: true, fullName: true, passwordHash: true },
    });

    if (!user) {
      throw new UnauthorizedException('User account is unavailable');
    }

    const validCurrent = await this.passwordService.verify(user.passwordHash, dto.currentPassword);
    if (!validCurrent) {
      throw new UnauthorizedException('Current password is incorrect');
    }

    if (dto.currentPassword === dto.newPassword) {
      throw new BadRequestException('New password must be different from current password');
    }

    const newHash = await this.passwordService.hash(dto.newPassword);
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: { passwordHash: newHash },
      });

      // Security policy: revoke all OTHER active sessions; preserve current session
      const revoked = await tx.authSession.updateMany({
        where: {
          userId: user.id,
          id: { not: currentSessionId },
          revokedAt: null,
        },
        data: { revokedAt: now },
      });

      await tx.auditLog.create({
        data: {
          actorUserId: user.id,
          actorType: 'USER',
          action: 'auth.password_changed',
          entityType: 'User',
          entityId: user.id,
          ipAddress: meta.ipAddress?.slice(0, 45),
          metadata: { revokedOtherSessions: revoked.count },
        },
      });
    });

    const rendered = renderPasswordChanged({
      fullName: user.fullName,
      changedAt: now.toISOString(),
    });
    await this.emailService.enqueueOrSendAsync({
      to: user.email,
      ...rendered,
      templateName: 'password_changed',
      dedupeKey: `pwd-changed:${user.id}:${now.getTime()}`,
    });

    return { success: true };
  }

  async listSessions(userId: string, currentSessionId: string) {
    const sessions = await this.prisma.authSession.findMany({
      where: { userId },
      select: {
        id: true,
        tokenFamilyId: true,
        userAgent: true,
        ipAddress: true,
        expiresAt: true,
        revokedAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    return {
      sessions: sessions.map((s) => ({
        ...s,
        isCurrent: s.id === currentSessionId,
      })),
    };
  }

  async revokeSession(userId: string, sessionId: string, meta: RequestMeta): Promise<{ success: boolean }> {
    const session = await this.prisma.authSession.findFirst({
      where: { id: sessionId, userId },
    });

    if (!session) {
      throw new NotFoundException('Session not found');
    }

    if (session.revokedAt === null) {
      await this.prisma.$transaction(async (tx) => {
        await tx.authSession.update({
          where: { id: session.id },
          data: { revokedAt: new Date() },
        });

        await tx.auditLog.create({
          data: {
            actorUserId: userId,
            actorType: 'USER',
            action: 'auth.session_revoked',
            entityType: 'AuthSession',
            entityId: session.id,
            ipAddress: meta.ipAddress?.slice(0, 45),
          },
        });
      });
    }

    return { success: true };
  }

  async verifyEmail(dto: VerifyEmailDto, meta: RequestMeta): Promise<{ success: boolean; email: string }> {
    const tokenHash = this.hashRefreshToken(dto.token.trim());
    const now = new Date();

    const record = await this.prisma.emailVerificationToken.findUnique({
      where: { tokenHash },
      include: {
        user: { select: { id: true, email: true, isActive: true, deletedAt: true } },
      },
    });

    if (!record || record.usedAt !== null || record.expiresAt <= now || !record.user || record.user.deletedAt !== null) {
      throw new BadRequestException('Invalid or expired verification token');
    }

    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.emailVerificationToken.updateMany({
        where: { id: record.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });

      if (claimed.count !== 1) {
        throw new BadRequestException('Verification token has already been used');
      }

      await tx.user.update({
        where: { id: record.userId },
        data: { emailVerifiedAt: now },
      });

      await tx.auditLog.create({
        data: {
          actorUserId: record.userId,
          actorType: 'USER',
          action: 'auth.email_verified',
          entityType: 'User',
          entityId: record.userId,
          ipAddress: meta.ipAddress?.slice(0, 45),
        },
      });
    });

    return { success: true, email: record.email };
  }

  async resendVerification(userId: string, meta: RequestMeta): Promise<{ success: boolean }> {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, isActive: true, deletedAt: null },
      select: { id: true, email: true, fullName: true, emailVerifiedAt: true },
    });

    if (!user) {
      throw new UnauthorizedException('User account is unavailable');
    }
    if (user.emailVerifiedAt !== null) {
      throw new BadRequestException('Email address is already verified');
    }

    const rawToken = randomBytes(32).toString('base64url');
    const ttl = this.configService.get<number>('EMAIL_VERIFICATION_TOKEN_TTL', 86400);
    const now = new Date();

    const tokenRecord = await this.prisma.$transaction(async (tx) => {
      await tx.emailVerificationToken.updateMany({
        where: { userId: user.id, usedAt: null },
        data: { usedAt: now },
      });

      const created = await tx.emailVerificationToken.create({
        data: {
          userId: user.id,
          email: user.email,
          tokenHash: this.hashRefreshToken(rawToken),
          expiresAt: new Date(Date.now() + ttl * 1000),
        },
      });

      await tx.auditLog.create({
        data: {
          actorUserId: user.id,
          actorType: 'USER',
          action: 'auth.verification_resent',
          entityType: 'EmailVerificationToken',
          entityId: created.id,
          ipAddress: meta.ipAddress?.slice(0, 45),
        },
      });

      return created;
    });

    const appUrl = this.configService.get<string>('APP_PUBLIC_URL', 'http://localhost:3000');
    const verifyUrl = `${appUrl.replace(/\/$/, '')}/verify-email?token=${encodeURIComponent(rawToken)}`;
    const rendered = renderEmailVerification({
      fullName: user.fullName,
      verifyUrl,
      expiresHours: Math.max(1, Math.round(ttl / 3600)),
    });

    await this.emailService.enqueueOrSendAsync({
      to: user.email,
      ...rendered,
      templateName: 'email_verification',
      dedupeKey: `verify:${tokenRecord.id}`,
    });

    return { success: true };
  }

  async forgotPassword(dto: ForgotPasswordDto, meta: RequestMeta): Promise<{ message: string }> {
    const email = this.normalizeEmail(dto.email);
    const user = await this.prisma.user.findFirst({
      where: { email, isActive: true, deletedAt: null },
      select: { id: true, email: true, fullName: true },
    });

    if (user) {
      const rawToken = randomBytes(32).toString('base64url');
      const ttl = this.configService.get<number>('PASSWORD_RESET_TOKEN_TTL', 3600);
      const now = new Date();

      const resetRecord = await this.prisma.$transaction(async (tx) => {
        await tx.passwordResetToken.updateMany({
          where: { userId: user.id, usedAt: null },
          data: { usedAt: now },
        });

        const created = await tx.passwordResetToken.create({
          data: {
            userId: user.id,
            tokenHash: this.hashRefreshToken(rawToken),
            expiresAt: new Date(Date.now() + ttl * 1000),
            requestedIp: meta.ipAddress?.slice(0, 45),
          },
        });

        await tx.auditLog.create({
          data: {
            actorUserId: user.id,
            actorType: 'USER',
            action: 'auth.password_reset_requested',
            entityType: 'PasswordResetToken',
            entityId: created.id,
            ipAddress: meta.ipAddress?.slice(0, 45),
          },
        });

        return created;
      });

      const appUrl = this.configService.get<string>('APP_PUBLIC_URL', 'http://localhost:3000');
      const resetUrl = `${appUrl.replace(/\/$/, '')}/reset-password?token=${encodeURIComponent(rawToken)}`;
      const rendered = renderPasswordReset({
        fullName: user.fullName,
        resetUrl,
        expiresMinutes: Math.max(1, Math.round(ttl / 60)),
      });

      await this.emailService.enqueueOrSendAsync({
        to: user.email,
        ...rendered,
        templateName: 'password_reset',
        dedupeKey: `reset:${resetRecord.id}`,
      });
    }

    return {
      message: 'If an account exists for this email, a password reset link has been sent.',
    };
  }

  async resetPassword(dto: ResetPasswordDto, meta: RequestMeta): Promise<{ success: boolean }> {
    const tokenHash = this.hashRefreshToken(dto.token.trim());
    const now = new Date();

    const record = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash },
      include: {
        user: { select: { id: true, email: true, fullName: true, isActive: true, deletedAt: true } },
      },
    });

    if (
      !record ||
      record.usedAt !== null ||
      record.expiresAt <= now ||
      !record.user ||
      !record.user.isActive ||
      record.user.deletedAt !== null
    ) {
      throw new BadRequestException('Invalid or expired password reset token');
    }

    const newHash = await this.passwordService.hash(dto.newPassword);

    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.passwordResetToken.updateMany({
        where: { id: record.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });

      if (claimed.count !== 1) {
        throw new BadRequestException('Password reset token has already been used');
      }

      await tx.user.update({
        where: { id: record.userId },
        data: { passwordHash: newHash },
      });

      // Revoke ALL active sessions on password reset
      const revoked = await tx.authSession.updateMany({
        where: { userId: record.userId, revokedAt: null },
        data: { revokedAt: now },
      });

      await tx.auditLog.create({
        data: {
          actorUserId: record.userId,
          actorType: 'USER',
          action: 'auth.password_reset_completed',
          entityType: 'User',
          entityId: record.userId,
          ipAddress: meta.ipAddress?.slice(0, 45),
          metadata: { revokedSessions: revoked.count },
        },
      });
    });

    const rendered = renderPasswordChanged({
      fullName: record.user.fullName,
      changedAt: now.toISOString(),
    });
    await this.emailService.enqueueOrSendAsync({
      to: record.user.email,
      ...rendered,
      templateName: 'password_changed',
      dedupeKey: `pwd-reset-done:${record.id}`,
    });

    return { success: true };
  }
}
