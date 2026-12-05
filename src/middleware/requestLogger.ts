import { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'node:crypto';
import { logger } from '../lib/logger';

function redactSensitiveUrl(url: string): string {
  return url.replace(/([?&](?:token|access_token|refresh_token|secret|pin|password|key)=)[^&]+/gi, '$1[redacted]');
}

/**
 * Structured HTTP request/response logger with correlation ID and query token redaction.
 */
export function requestLogger(req: Request, res: Response, next: NextFunction): void {
  if (process.env.NODE_ENV === 'test') {
    next();
    return;
  }

  const incomingId = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'].trim() : '';
  const requestId = incomingId && incomingId.length <= 128 ? incomingId : randomUUID();
  (req as any).requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  const startedAt = process.hrtime.bigint();

  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const rawUrl = typeof req.originalUrl === 'string' && req.originalUrl ? req.originalUrl : req.url || '/';
    const safeUrl = redactSensitiveUrl(rawUrl);
    const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';

    logger[level](`${req.method} ${safeUrl}`, {
      request_id: requestId,
      method: req.method,
      path: safeUrl,
      status_code: res.statusCode,
      duration_ms: Math.round(durationMs * 100) / 100,
      user_id: (req as any).user?.id,
      clinic_id: (req as any).user?.clinic_id,
    });
  });

  next();
}
