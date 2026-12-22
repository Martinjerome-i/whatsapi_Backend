import { createParamDecorator, ExecutionContext } from '@nestjs/common';

export interface AuthenticatedApiToken {
  tokenId: string;
  tenantId: string;
  instanceId: string | null;
  scopes: string[];
}

export const CurrentApiToken = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthenticatedApiToken => {
    const request = ctx.switchToHttp().getRequest<{ apiToken: AuthenticatedApiToken }>();
    return request.apiToken;
  },
);
