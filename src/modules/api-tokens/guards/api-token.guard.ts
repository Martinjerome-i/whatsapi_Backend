import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { ApiTokenService } from '../api-token.service.js';
import { AuthenticatedApiToken } from '../decorators/current-api-token.decorator.js';

@Injectable()
export class ApiTokenGuard implements CanActivate {
  constructor(private readonly apiTokenService: ApiTokenService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<
      FastifyRequest & {
        apiToken?: AuthenticatedApiToken;
        params?: Record<string, string | undefined>;
      }
    >();

    const authHeader = request.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing or invalid API Bearer token');
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      throw new UnauthorizedException('Missing API token');
    }

    const targetInstanceId = request.params?.instanceId?.trim();
    const validated = await this.apiTokenService.validateBearerToken(token, targetInstanceId);
    request.apiToken = validated;
    return true;
  }
}

export function assertTokenScope(token: AuthenticatedApiToken, requiredScope: string): void {
  if (!token.scopes.includes(requiredScope)) {
    throw new ForbiddenException(`API token missing required scope: ${requiredScope}`);
  }
}
