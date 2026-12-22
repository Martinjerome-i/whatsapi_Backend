import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { getCorrelationId, sanitizeCorrelationId } from '../observability/request-context.js';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const reply = ctx.getResponse<FastifyReply>();
    const request = ctx.getRequest<FastifyRequest>();

    const correlationId =
      getCorrelationId() ??
      (request as FastifyRequest & { correlationId?: string }).correlationId ??
      sanitizeCorrelationId(request.headers['x-request-id'] ?? request.headers['x-correlation-id']);

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const res = exception.getResponse();
      const body =
        typeof res === 'string'
          ? { statusCode: status, message: res }
          : { statusCode: status, ...(res as Record<string, unknown>) };

      void reply.status(status).send({
        ...body,
        correlationId,
        timestamp: new Date().toISOString(),
        path: request.url,
      });
      return;
    }

    const message = exception instanceof Error ? exception.message : 'Unexpected error';
    this.logger.error(
      `Unhandled exception [correlationId=${correlationId}] on ${request.method} ${request.url}: ${message}`,
    );

    void reply.status(HttpStatus.INTERNAL_SERVER_ERROR).send({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      message: 'Internal server error',
      correlationId,
      timestamp: new Date().toISOString(),
      path: request.url,
    });
  }
}
