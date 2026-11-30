export class DomainError extends Error {
  constructor(readonly code: string, readonly httpStatus: number, readonly details: Record<string, unknown> = {}) {
    super(code);
  }
}

export const err = {
  unauthenticated: () => new DomainError('unauthenticated', 401),
  forbidden: (code = 'forbidden', details?: Record<string, unknown>) => new DomainError(code, 403, details),
  notFound: (code = 'not_found') => new DomainError(code, 404),
  conflict: (code: string, details?: Record<string, unknown>) => new DomainError(code, 409, details),
  gone: (code: string, details?: Record<string, unknown>) => new DomainError(code, 410, details),
  invalid: (code: string, details?: Record<string, unknown>) => new DomainError(code, 422, details),
  tooMany: (code: string, details?: Record<string, unknown>) => new DomainError(code, 429, details),
  unavailable: (code: string, details?: Record<string, unknown>) => new DomainError(code, 503, details),
};
