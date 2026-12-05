import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import slowDown from 'express-slow-down';
import mongoSanitize from 'express-mongo-sanitize';
import { z } from 'zod';
import { Request, Response, NextFunction } from 'express';

// 1. Helmet — HTTP security headers
export const helmetConfig = helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "*.supabase.co"],
    },
  },
  hsts: { maxAge: 31536000, includeSubDomains: true },
});

// 2. Rate limiters
export const authRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10, // 10 login/register attempts per 15 min
  message: { error: { message: 'Too many authentication attempts. Try again in 15 minutes.', code: 'RATE_LIMITED' } },
  standardHeaders: true,
  legacyHeaders: false,
});

export const refreshRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 30, // 30 refresh/logout attempts per 15 min per IP
  message: { error: { message: 'Too many session refresh attempts. Try again shortly.', code: 'RATE_LIMITED' } },
  standardHeaders: true,
  legacyHeaders: false,
});

export const supervisorAuthRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 15, // Tight PIN brute-force budget per user/IP
  keyGenerator: (req: Request) => String(req.user?.id || req.ip || 'anonymous'),
  message: { error: { message: 'Too many supervisor authorization attempts. Try again in 15 minutes.', code: 'RATE_LIMITED' } },
  standardHeaders: true,
  legacyHeaders: false,
});

export const publicRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 60, // 60 public lookups per 15 min per IP
  message: { error: { message: 'Too many public requests. Please try again later.', code: 'RATE_LIMITED' } },
  standardHeaders: true,
  legacyHeaders: false,
});

export const apiRateLimit = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 600, // 600 requests per minute per IP (supports multi-terminal NAT clinics)
  message: { error: { code: 'RATE_LIMITED', message: 'Too many requests. Please wait a moment and retry.' } },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req: any) => req.user?.role === 'SUPER_ADMIN',
});

export const userApiRateLimit = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 240, // 240 authenticated requests per minute per user
  keyGenerator: (req: Request) => String(req.user?.id || req.ip || 'anonymous'),
  message: { error: { code: 'RATE_LIMITED', message: 'User rate limit exceeded. Please retry shortly.' } },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req: Request) => !req.user || req.user.role === 'SUPER_ADMIN',
});

export const billScanRateLimit = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 20, // 20 OCR scans per hour (AI API cost control)
  keyGenerator: (req: Request) => String(req.user?.clinic_id || req.user?.id || req.ip || 'anonymous'),
  message: { error: { message: 'Bill scan limit reached. Try again in an hour.', code: 'OCR_LIMIT' } },
  standardHeaders: true,
  legacyHeaders: false,
});

// 3. Slow down brute force (slows response, doesn't block)
export const speedLimiter = slowDown({
  windowMs: 15 * 60 * 1000,
  delayAfter: 5,
  delayMs: () => 500, // delay 500ms after 5 hits
});

// 4. Input sanitization — strip $ and . from keys
export const sanitizeInput = mongoSanitize();

// 5. UUID & Safe ID validation helpers — attach via router.param('id', ...)
export function validateUUID(id: string): boolean {
  return z.string().uuid().safeParse(id).success;
}

export const requireValidUUID = (req: Request, res: Response, next: NextFunction) => {
  if (req.params.id && req.params.id !== 'returns') {
    if (!validateUUID(req.params.id)) {
      return res.status(400).json({ error: { message: 'Invalid ID format', code: 'INVALID_ID' } });
    }
  }
  next();
};
