// One error format for the whole API:
// { "error": { "code": "ORDER_NOT_FOUND", "message": "...", "details": {...} }, "request_id": "..." }

export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const errors = {
  badRequest: (code: string, message: string, details?: unknown) => new AppError(400, code, message, details),
  unauthorized: (message = 'Missing or invalid bearer token') => new AppError(401, 'UNAUTHORIZED', message),
  forbidden: (message = 'You are not allowed to do this') => new AppError(403, 'FORBIDDEN', message),
  notFound: (what: string) => new AppError(404, `${what.toUpperCase()}_NOT_FOUND`, `${what} not found`),
  conflict: (code: string, message: string, details?: unknown) => new AppError(409, code, message, details),
  unprocessable: (code: string, message: string, details?: unknown) => new AppError(422, code, message, details),
};
