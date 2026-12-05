import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase';

export const healthRouter = Router();

async function checkDatabaseHealth(): Promise<{ status: 'connected' | 'disconnected'; latencyMs: number }> {
  const start = Date.now();
  try {
    if (process.env.DATABASE_URL) {
      const { default: sql } = await import('../db');
      await sql`SELECT 1`;
    } else {
      const { error } = await supabaseAdmin.from('clinics').select('id').limit(1);
      if (error) throw error;
    }
    return { status: 'connected', latencyMs: Date.now() - start };
  } catch {
    return { status: 'disconnected', latencyMs: -1 };
  }
}

healthRouter.get('/live', (_req, res) => {
  res.json({
    status: 'alive',
    timestamp: new Date().toISOString(),
    uptime_seconds: Math.floor(process.uptime()),
  });
});

healthRouter.get('/ready', async (_req, res) => {
  const db = await checkDatabaseHealth();
  const payload = {
    status: db.status === 'connected' ? 'ready' : 'not_ready',
    timestamp: new Date().toISOString(),
    db: {
      status: db.status,
      latency_ms: db.latencyMs,
    },
  };
  if (db.status !== 'connected') {
    return res.status(503).json(payload);
  }
  return res.json(payload);
});

healthRouter.get('/', async (_req, res) => {
  const db = await checkDatabaseHealth();
  const mem = process.memoryUsage();

  res.json({
    status: db.status === 'connected' ? 'ok' : 'degraded',
    timestamp: new Date().toISOString(),
    version: '1.0.0',
    uptime_seconds: Math.floor(process.uptime()),
    db: {
      status: db.status,
      latency_ms: db.latencyMs,
    },
    memory: {
      rss_mb: Math.round(mem.rss / 1024 / 1024),
      heap_used_mb: Math.round(mem.heapUsed / 1024 / 1024),
      heap_total_mb: Math.round(mem.heapTotal / 1024 / 1024),
    },
  });
});

