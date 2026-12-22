import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import { RequestMeta } from '../auth/auth.service.js';
import { UpdateProfileDto } from './dto/update-profile.dto.js';

@Injectable()
export class UsersService {
  constructor(private readonly prisma: PrismaService) {}

  async getProfile(userId: string) {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, isActive: true, deletedAt: null },
      select: {
        id: true,
        email: true,
        fullName: true,
        emailVerifiedAt: true,
        isActive: true,
        lastLoginAt: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (!user) {
      throw new UnauthorizedException('User account is unavailable');
    }

    return { user };
  }

  async updateProfile(userId: string, dto: UpdateProfileDto, meta: RequestMeta) {
    const fullName = dto.fullName.trim();

    const user = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.user.update({
        where: { id: userId },
        data: { fullName },
        select: {
          id: true,
          email: true,
          fullName: true,
          emailVerifiedAt: true,
          isActive: true,
          lastLoginAt: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      await tx.auditLog.create({
        data: {
          actorUserId: userId,
          actorType: 'USER',
          action: 'user.profile_updated',
          entityType: 'User',
          entityId: userId,
          ipAddress: meta.ipAddress?.slice(0, 45),
          metadata: { updatedFields: ['fullName'] },
        },
      });

      return updated;
    });

    return { user };
  }
}
