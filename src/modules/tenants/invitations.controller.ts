import { Body, Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { AuthenticatedUser, CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { RateLimit } from '../rate-limit/rate-limit.decorator.js';
import { AcceptInvitationDto } from './dto/accept-invitation.dto.js';
import { TenantsService } from './tenants.service.js';

@Controller('invitations')
export class InvitationsController {
  constructor(private readonly tenantsService: TenantsService) {}

  @HttpCode(HttpStatus.OK)
  @RateLimit({
    category: 'invitation_accept',
    scope: 'user',
    defaultLimit: 10,
    defaultWindowSeconds: 60,
    sensitive: true,
  })
  @Post('accept')
  async accept(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: AcceptInvitationDto,
    @Req() request: FastifyRequest,
  ) {
    const ua = request.headers['user-agent'];
    return this.tenantsService.acceptInvitation(user.userId, user.email, dto, {
      userAgent: typeof ua === 'string' ? ua : undefined,
      ipAddress: request.ip,
    });
  }
}
