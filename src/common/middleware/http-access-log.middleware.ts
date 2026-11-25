import { Logger } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import type { RequestWithUser } from '../auth/authenticated-user';

const logger = new Logger('HttpAccess');

/** First hop of X-Forwarded-For (Caddy puts the real client there), else the socket address. */
export function clientIp(req: Request): string | undefined {
  const forwarded = req.headers['x-forwarded-for'];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const first = raw?.split(',')[0]?.trim();
  return first || req.ip || undefined;
}

/**
 * Leaves one structured line per finished HTTP request so traffic can be
 * measured (requests per day, per route, per user). The query string is never
 * logged: it can carry tokens. Only the user id is logged, not the email.
 * CORS preflights are skipped; they carry no information.
 *
 * It reads `req.user` when the response finishes, because SessionAuthGuard
 * resolves it after this middleware has already run.
 */
export function httpAccessLog(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (req.method === 'OPTIONS') {
    next();
    return;
  }

  const startedAt = process.hrtime.bigint();
  res.on('finish', () => {
    const user = (req as RequestWithUser).user;
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const path = (req.originalUrl || req.url).split('?')[0];
    const status = res.statusCode;
    logger.log({
      message: `${req.method} ${path} ${status}`,
      method: req.method,
      path,
      status,
      durationMs: Math.round(durationMs),
      ip: clientIp(req),
      userId: user?.id ?? null,
      role: user?.role?.name ?? null,
      bytes: Number(res.getHeader('content-length')) || undefined,
      userAgent:
        String(req.headers['user-agent'] ?? '').slice(0, 120) || undefined,
    });
  });
  next();
}
