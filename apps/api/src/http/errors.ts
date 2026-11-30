import type { FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { DomainError } from '../platform/errors';

export function registerErrorHandler(app: FastifyInstance): void {
  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send({ error: { code: 'not_found', messageKey: 'errors.not_found' } });
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof DomainError) {
      return reply.code(error.httpStatus).send({ error: { ...error.details, code: error.code, messageKey: `errors.${error.code}` } });
    }
    if (error instanceof ZodError) {
      return reply.code(422).send({ error: { code: 'invalid_request', messageKey: 'errors.invalid_request', issues: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) } });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: { code: 'bad_request', messageKey: 'errors.bad_request' } });
    }
    request.log.error(error);
    return reply.code(500).send({ error: { code: 'internal_error', messageKey: 'errors.internal_error' } });
  });
}
