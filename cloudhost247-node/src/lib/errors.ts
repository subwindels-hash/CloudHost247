export class HttpError extends Error {
  constructor(public readonly statusCode: number, message: string, public readonly code = 'ERROR') {
    super(message);
    this.name = 'HttpError';
  }
}

export class ValidationError extends HttpError {
  constructor(message: string) {
    super(400, message, 'VALIDATION_ERROR');
  }
}

export class UnauthorizedError extends HttpError {
  constructor(message = 'Unauthorized') {
    super(401, message, 'UNAUTHORIZED');
  }
}

export class ConflictError extends HttpError {
  constructor(message: string) {
    super(409, message, 'CONFLICT');
  }
}

export class ForbiddenError extends HttpError {
  constructor(message = 'You do not have permission to perform this action') {
    super(403, message, 'FORBIDDEN');
  }
}

/**
 * The caller is authenticated but has not verified their email address. A distinct code (rather than
 * the generic FORBIDDEN) lets a client send the person to the verification page instead of telling
 * them they lack permission. See src/lib/require-auth.ts, the only place that throws it.
 */
export class EmailVerificationRequiredError extends HttpError {
  constructor(message = 'Verify your email address to access your account.') {
    super(403, message, 'EMAIL_VERIFICATION_REQUIRED');
  }
}

export class NotFoundError extends HttpError {
  constructor(message = 'Resource not found') {
    super(404, message, 'NOT_FOUND');
  }
}

export class TooManyRequestsError extends HttpError {
  constructor(message = 'Too many requests. Please wait and try again.') {
    super(429, message, 'TOO_MANY_REQUESTS');
  }
}

export class ServiceUnavailableError extends HttpError {
  constructor(message = 'This service is temporarily unavailable') {
    super(503, message, 'SERVICE_UNAVAILABLE');
  }
}

export class UpstreamError extends HttpError {
  constructor(message = 'The upstream provider returned an unexpected response') {
    super(502, message, 'UPSTREAM_ERROR');
  }
}
