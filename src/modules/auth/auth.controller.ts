import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { RateLimit } from '../rate-limit/rate-limit.decorator.js';
import { AuthService } from './auth.service.js';
import { AuthenticatedUser, CurrentUser } from './decorators/current-user.decorator.js';
import { Public } from './decorators/public.decorator.js';
import { ChangePasswordDto } from './dto/change-password.dto.js';
import { ForgotPasswordDto } from './dto/forgot-password.dto.js';
import { LoginDto } from './dto/login.dto.js';
import { RegisterDto } from './dto/register.dto.js';
import { ResetPasswordDto } from './dto/reset-password.dto.js';
import { VerifyEmailDto } from './dto/verify-email.dto.js';

const REFRESH_COOKIE_NAME = 'refreshToken';
const REFRESH_COOKIE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly configService: ConfigService,
  ) {}

  private getAllowedOrigins(): string[] {
    const raw =
      this.configService.get<string>('CORS_ALLOWED_ORIGINS') ||
      this.configService.get<string>('FRONTEND_URL', 'http://localhost:3000');
    return raw
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean);
  }

  private assertValidOrigin(request: FastifyRequest): void {
    const allowed = this.getAllowedOrigins();
    const originHeader = request.headers.origin;
    if (originHeader) {
      if (!allowed.includes(originHeader)) {
        throw new ForbiddenException('Origin not allowed');
      }
      return;
    }

    const refererHeader = request.headers.referer;
    if (typeof refererHeader === 'string' && refererHeader.length > 0) {
      try {
        const refOrigin = new URL(refererHeader).origin;
        if (!allowed.includes(refOrigin)) {
          throw new ForbiddenException('Referer origin not allowed');
        }
        return;
      } catch (err) {
        if (err instanceof ForbiddenException) throw err;
        throw new ForbiddenException('Invalid referer origin');
      }
    }

    const isProd = this.configService.get<string>('NODE_ENV') === 'production';
    if (isProd && request.cookies?.[REFRESH_COOKIE_NAME]) {
      throw new ForbiddenException('Origin header is required for cookie-authenticated requests');
    }
  }

  private getCookieOptions() {
    const isProd = this.configService.get<string>('NODE_ENV') === 'production';
    const configuredSecure = this.configService.get<boolean | undefined>('COOKIE_SECURE');
    const secure = isProd ? true : Boolean(configuredSecure);
    const sameSite = this.configService.get<'lax' | 'strict' | 'none'>('COOKIE_SAME_SITE', 'lax');

    return {
      httpOnly: true,
      secure,
      sameSite,
      path: '/auth',
      maxAge: REFRESH_COOKIE_MAX_AGE_SECONDS,
    };
  }

  private setRefreshCookie(reply: FastifyReply, token: string): void {
    reply.setCookie(REFRESH_COOKIE_NAME, token, this.getCookieOptions());
  }

  private clearRefreshCookie(reply: FastifyReply): void {
    const opts = this.getCookieOptions();
    reply.clearCookie(REFRESH_COOKIE_NAME, {
      httpOnly: opts.httpOnly,
      secure: opts.secure,
      sameSite: opts.sameSite,
      path: opts.path,
    });
  }

  private extractMeta(request: FastifyRequest) {
    const ua = request.headers['user-agent'];
    return {
      userAgent: typeof ua === 'string' ? ua : undefined,
      ipAddress: request.ip,
    };
  }

  @Public()
  @RateLimit({
    category: 'auth_register',
    scope: 'ip',
    limitEnvKey: 'AUTH_REGISTER_LIMIT',
    windowEnvKey: 'AUTH_REGISTER_WINDOW_SECONDS',
    defaultLimit: 5,
    defaultWindowSeconds: 60,
    sensitive: true,
  })
  @Post('register')
  async register(
    @Body() dto: RegisterDto,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const { response, refreshToken } = await this.authService.register(
      dto,
      this.extractMeta(request),
    );
    this.setRefreshCookie(reply, refreshToken);
    return response;
  }

  @Public()
  @HttpCode(HttpStatus.OK)
  @RateLimit({
    category: 'auth_login',
    scope: 'ip',
    limitEnvKey: 'AUTH_LOGIN_LIMIT',
    windowEnvKey: 'AUTH_LOGIN_WINDOW_SECONDS',
    defaultLimit: 5,
    defaultWindowSeconds: 60,
    sensitive: true,
  })
  @Post('login')
  async login(
    @Body() dto: LoginDto,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const { response, refreshToken } = await this.authService.login(
      dto,
      this.extractMeta(request),
    );
    this.setRefreshCookie(reply, refreshToken);
    return response;
  }

  @Public()
  @HttpCode(HttpStatus.OK)
  @RateLimit({
    category: 'auth_refresh',
    scope: 'ip',
    defaultLimit: 20,
    defaultWindowSeconds: 60,
    sensitive: true,
  })
  @Post('refresh')
  async refresh(
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    this.assertValidOrigin(request);
    const token = request.cookies?.[REFRESH_COOKIE_NAME];
    try {
      const { response, refreshToken } = await this.authService.refresh(
        token,
        this.extractMeta(request),
      );
      this.setRefreshCookie(reply, refreshToken);
      return response;
    } catch (err) {
      this.clearRefreshCookie(reply);
      throw err;
    }
  }

  @Public()
  @HttpCode(HttpStatus.OK)
  @Post('logout')
  async logout(
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    this.assertValidOrigin(request);
    const token = request.cookies?.[REFRESH_COOKIE_NAME];
    const result = await this.authService.logout(token);
    this.clearRefreshCookie(reply);
    return result;
  }

  @HttpCode(HttpStatus.OK)
  @Post('logout-all')
  async logoutAll(
    @CurrentUser() user: AuthenticatedUser,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.authService.logoutAll(user.userId, this.extractMeta(request));
    this.clearRefreshCookie(reply);
    return result;
  }

  @Get('me')
  async me(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.getMe(user.userId);
  }

  @HttpCode(HttpStatus.OK)
  @RateLimit({
    category: 'auth_change_password',
    scope: 'user',
    defaultLimit: 5,
    defaultWindowSeconds: 60,
    sensitive: true,
  })
  @Post('change-password')
  async changePassword(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ChangePasswordDto,
    @Req() request: FastifyRequest,
  ) {
    return this.authService.changePassword(
      user.userId,
      user.sessionId,
      dto,
      this.extractMeta(request),
    );
  }

  @Get('sessions')
  async listSessions(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.listSessions(user.userId, user.sessionId);
  }

  @Delete('sessions/:sessionId')
  async revokeSession(
    @CurrentUser() user: AuthenticatedUser,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Req() request: FastifyRequest,
  ) {
    return this.authService.revokeSession(user.userId, sessionId, this.extractMeta(request));
  }

  @Public()
  @HttpCode(HttpStatus.OK)
  @RateLimit({
    category: 'email_verify',
    scope: 'ip',
    defaultLimit: 10,
    defaultWindowSeconds: 60,
    sensitive: true,
  })
  @Post('verify-email')
  async verifyEmail(@Body() dto: VerifyEmailDto, @Req() request: FastifyRequest) {
    return this.authService.verifyEmail(dto, this.extractMeta(request));
  }

  @HttpCode(HttpStatus.OK)
  @RateLimit({
    category: 'email_resend',
    scope: 'user',
    limitEnvKey: 'EMAIL_RESEND_LIMIT',
    windowEnvKey: 'EMAIL_RESEND_WINDOW_SECONDS',
    defaultLimit: 3,
    defaultWindowSeconds: 60,
    sensitive: true,
  })
  @Post('resend-verification')
  async resendVerification(
    @CurrentUser() user: AuthenticatedUser,
    @Req() request: FastifyRequest,
  ) {
    return this.authService.resendVerification(user.userId, this.extractMeta(request));
  }

  @Public()
  @HttpCode(HttpStatus.OK)
  @RateLimit({
    category: 'auth_forgot_password',
    scope: 'ip',
    limitEnvKey: 'AUTH_PASSWORD_RESET_LIMIT',
    windowEnvKey: 'AUTH_PASSWORD_RESET_WINDOW_SECONDS',
    defaultLimit: 3,
    defaultWindowSeconds: 60,
    sensitive: true,
  })
  @Post('forgot-password')
  async forgotPassword(@Body() dto: ForgotPasswordDto, @Req() request: FastifyRequest) {
    return this.authService.forgotPassword(dto, this.extractMeta(request));
  }

  @Public()
  @HttpCode(HttpStatus.OK)
  @RateLimit({
    category: 'auth_reset_password',
    scope: 'ip',
    limitEnvKey: 'AUTH_PASSWORD_RESET_LIMIT',
    windowEnvKey: 'AUTH_PASSWORD_RESET_WINDOW_SECONDS',
    defaultLimit: 3,
    defaultWindowSeconds: 60,
    sensitive: true,
  })
  @Post('reset-password')
  async resetPassword(@Body() dto: ResetPasswordDto, @Req() request: FastifyRequest) {
    return this.authService.resetPassword(dto, this.extractMeta(request));
  }
}
