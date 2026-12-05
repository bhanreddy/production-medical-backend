import './config/env';
import './instrument';
import { createApp } from './app';
import { printServerReady } from './lib/consoleStyle';
import sql from './db';
import { runPendingMigrations } from './lib/runMigrations';
import { BackgroundJobService } from './services/backgroundJobs';
import { closeAllClients } from './lib/sseManager';
import { logger } from './lib/logger';

// Default 5001: macOS often binds 5000 to AirPlay Receiver, which returns 403 to random HTTP and blocks the API.
const PORT = process.env.X_ZOHO_CATALYST_LISTEN_PORT || process.env.PORT || 5001;

async function start() {
  if (process.env.X_ZOHO_CATALYST_LISTEN_PORT && !process.env.DATABASE_URL) {
    throw new Error('Catalyst requires DATABASE_URL for authoritative PostgreSQL persistence');
  }

  let ready = false;
  let shuttingDown = false;
  const app = createApp();

  // Bind immediately for AppSail cold starts, but reject traffic until initialization succeeds or during shutdown drain.
  const express = await import('express');
  const gateway = express.default();
  gateway.use('/api/health/live', (_req, res) => {
    res.json({ status: 'alive', ready, shutting_down: shuttingDown, timestamp: new Date().toISOString() });
  });
  gateway.use((req, res, next) => {
    if (ready && !shuttingDown) return next();
    if (req.path === '/api/health/ready') {
      return res.status(503).json({ status: shuttingDown ? 'shutting_down' : 'starting' });
    }
    return res.status(503).json({ status: shuttingDown ? 'shutting_down' : 'starting' });
  });
  gateway.use(app);

  const server = gateway.listen(PORT, () => printServerReady(Number(PORT)));

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    ready = false;
    logger.info('Graceful shutdown initiated', { signal });

    const forceTimer = setTimeout(() => {
      logger.error('Graceful shutdown timed out; forcing exit', { signal });
      process.exit(1);
    }, 15_000);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();

    try {
      const closedSse = closeAllClients();
      if (closedSse > 0) {
        logger.info('Closed active SSE streams prior to shutdown', { closedSse });
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await BackgroundJobService.stopWorker();
      await sql.end({ timeout: 5 });
      clearTimeout(forceTimer);
      logger.info('Graceful shutdown completed', { signal });
      process.exit(0);
    } catch (err) {
      clearTimeout(forceTimer);
      logger.error('Graceful shutdown error', { signal, err });
      process.exit(1);
    }
  };

  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection', { err: reason instanceof Error ? reason : new Error(String(reason)) });
  });
  process.on('uncaughtException', (err) => {
    logger.error('Uncaught exception', { err });
    void shutdown('uncaughtException');
  });

  try {
    await runPendingMigrations();
  } catch (err) {
    logger.error('Startup migrations failed', { err });
    server.close();
    await sql.end({ timeout: 5 });
    process.exitCode = 1;
    return;
  }

  // Open the pool before accepting traffic. A new pooler connection costs more than the query itself.
  try {
    await Promise.all([sql`SELECT 1`, sql`SELECT 1`]);
  } catch (err) {
    logger.error('Database connection warmup failed', { err });
    if (process.env.DATABASE_URL) {
      server.close();
      await sql.end({ timeout: 5 });
      process.exitCode = 1;
      return;
    }
  }

  BackgroundJobService.startWorker();
  ready = true;
}

start().catch(error => { logger.error('Server startup failed', { message: error.message }); process.exitCode = 1; });
