import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import { requestLogger } from './middleware/requestLogger';
import dotenv from 'dotenv';
import compression from 'compression';
import { routes } from './routes';
import { v1Router } from './v1';

import { publicRouter } from './routes/public';
import { healthRouter } from './routes/health';
import { v1HealthRouter } from './v1/healthRouter';
import { errorHandler } from './middleware/errorHandler';
import { requireAuth } from './middleware/auth';
import { AppError } from './lib/appError';
import {
  helmetConfig,
  authRateLimit,
  refreshRateLimit,
  supervisorAuthRateLimit,
  publicRateLimit,
  apiRateLimit,
  sanitizeInput,
} from './middleware/security';
import { initSentry, sentryErrorHandler } from './lib/sentry';

if (process.env.NODE_ENV !== 'test') dotenv.config();

export function createApp(): express.Application {
  initSentry();

  const app = express();
  const envTrustProxy = process.env.TRUST_PROXY;
  if (envTrustProxy !== undefined && envTrustProxy !== '' && envTrustProxy !== 'false' && envTrustProxy !== '0') {
    app.set('trust proxy', envTrustProxy === 'true' ? 1 : Number(envTrustProxy) || envTrustProxy);
  } else if (process.env.X_ZOHO_CATALYST_LISTEN_PORT || process.env.RENDER || process.env.NODE_ENV === 'production') {
    app.set('trust proxy', 1);
  }
  // gzip holds small writes until its window fills, which would delay live events indefinitely.
  app.use(compression({
    filter: (req, res) =>
      !String(res.getHeader('Content-Type') ?? '').startsWith('text/event-stream') && compression.filter(req, res),
  }));

  // AppSail's edge handles preflights and injects CORS headers for Authorized Domains.
  // Adding them here as well produces duplicate headers that browsers reject.
  if (!process.env.X_ZOHO_CATALYST_LISTEN_PORT) {
    const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const corsAllowAll = allowedOrigins.includes('*');

    app.use(
      cors(
        corsAllowAll
          ? { origin: true }
          : {
              origin(origin, callback) {
                if (!origin || allowedOrigins.includes(origin)) {
                  callback(null, true);
                } else {
                  callback(new AppError(403, 'Not allowed by CORS', 'CORS_NOT_ALLOWED'));
                }
              },
            },
      ),
    );
  }

  app.use(helmetConfig);
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ limit: '2mb', extended: true }));
  app.use(sanitizeInput);
  app.use(requestLogger);

  app.get('/api/openapi.json', requireAuth, (_req, res) => {
    const candidates = [
      path.resolve(process.cwd(), 'docs', 'openapi.json'),
      path.resolve(__dirname, '..', 'docs', 'openapi.json'),
    ];
    const specPath = candidates.find((p) => fs.existsSync(p));
    if (!specPath) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'OpenAPI specification not generated' } });
    }
    return res.type('application/json').sendFile(specPath);
  });

  app.use('/public', publicRateLimit, publicRouter);

  app.use(['/api/auth/login', '/api/auth/register'], authRateLimit);
  app.use(['/api/auth/refresh', '/api/auth/logout'], refreshRateLimit);
  app.use('/api/orders/:id/tracking', publicRateLimit);
  app.use('/api/health', healthRouter);
  app.use('/api/v1', v1HealthRouter);
  app.use('/api/v1', apiRateLimit, v1Router);
  app.use('/api', apiRateLimit, routes);
  app.use('/api', (_req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'This API endpoint does not exist.' } }));

  sentryErrorHandler(app);
  app.use(errorHandler);

  return app;
}

