import { TenantPlanTier, TenantRole, TenantStatus } from '@prisma/client';

export interface SafeUserDto {
  id: string;
  email: string;
  fullName: string;
  emailVerifiedAt: Date | null;
  isActive: boolean;
  lastLoginAt: Date | null;
  createdAt: Date;
}

export interface TenantSummaryDto {
  id: string;
  name: string;
  slug: string;
  planTier: TenantPlanTier;
  status: TenantStatus;
  role: TenantRole;
}

export interface RegisterResponseDto {
  user: SafeUserDto;
  tenant: TenantSummaryDto;
  accessToken: string;
}

export interface LoginResponseDto {
  user: SafeUserDto;
  tenants: TenantSummaryDto[];
  accessToken: string;
}

export interface RefreshResponseDto {
  accessToken: string;
}

export interface MeResponseDto {
  user: SafeUserDto;
  tenants: TenantSummaryDto[];
}
