import fs from 'fs';
import path from 'path';
import sql from '../db';
import { logger } from './logger';

const MIGRATIONS_DIR = path.join(__dirname, '../../migrations');

/** Deterministic dependency order while preserving existing _app_migrations names. */
export function sortMigrationFiles(files: string[]): string[] {
  const rank = (name: string): [number, number, string] => {
    if (name.startsWith('000_')) return [0, 0, name];
    if (name.startsWith('00_')) return [0, 1, name];
    if (name === 'phase_789_features.sql') return [4, 5, name];
    if (name === 'v1_offline_sync.sql') return [4, 6, name];
    const m = name.match(/^(\d+)_/);
    if (m) return [Number(m[1]), 0, name];
    return [10_000, 0, name];
  };
  return [...files].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    return ra[0] - rb[0] || ra[1] - rb[1] || ra[2].localeCompare(rb[2]);
  });
}

/** Apply idempotent SQL migrations from backend/migrations in dependency order. */
export async function runPendingMigrations(): Promise<void> {
  if (!fs.existsSync(MIGRATIONS_DIR)) {
    logger.warn('Migrations directory not found', { dir: MIGRATIONS_DIR });
    return;
  }

  const files = sortMigrationFiles(fs.readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql')));
  // A shared transaction lock keeps concurrent replicas from applying the same
  // migration. SQL changes and their ledger entries commit or roll back together.
  await sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended('medical-pos:migrations', 0))`;
    await tx.unsafe(`CREATE TABLE IF NOT EXISTS _app_migrations (
      name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const applied = await tx<{ name: string }[]>`SELECT name FROM _app_migrations`;
    const appliedSet = new Set(applied.map(row => row.name));
    for (const file of files) {
      if (appliedSet.has(file)) continue;
      try {
        await tx.unsafe(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
        await tx`INSERT INTO _app_migrations (name) VALUES (${file})`;
        logger.info('Migration prepared', { file });
      } catch (error) {
        logger.error('Migration failed', { file, message: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    }
  });
}
