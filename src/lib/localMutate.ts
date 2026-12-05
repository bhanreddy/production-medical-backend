import { v4 as uuidv4 } from 'uuid';
import { localDb } from '../local-db';

type Operation = 'INSERT' | 'UPDATE' | 'DELETE';

interface MutateOptions {
  table: string;
  operation: Operation;
  data: Record<string, any>;
}

const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/i;

function assertSafeIdentifier(name: string, kind: string): void {
  if (!IDENTIFIER_RE.test(name)) {
    throw new Error(`Unsafe SQL ${kind}: ${name}`);
  }
}

function normalizeSqliteValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

export function localMutate({ table, operation, data }: MutateOptions): any {
  assertSafeIdentifier(table, 'table');
  const localId: string = data._local_id ?? data.id ?? uuidv4();
  const now = new Date().toISOString();
  const sanitizedData: Record<string, any> = {};
  for (const [k, v] of Object.entries(data)) {
    assertSafeIdentifier(k, 'column');
    if (v !== undefined) sanitizedData[k] = normalizeSqliteValue(v);
  }
  const record = { _deleted: 0, ...sanitizedData, _local_id: localId, _synced: 0, _updated_at: now };

  const executeAtomic = localDb.transaction(() => {
    if (operation === 'DELETE') {
      localDb.prepare(
        `UPDATE ${table} SET _deleted=1, _synced=0, _updated_at=? WHERE _local_id=? OR id=?`
      ).run(now, localId, localId);
      localDb.prepare(
        `INSERT OR REPLACE INTO sync_queue(id, table_name, record_id, operation, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(uuidv4(), table, localId, operation, JSON.stringify(record), now);
      return record;
    }

    if (operation === 'UPDATE') {
      const existing = localDb
        .prepare(`SELECT * FROM ${table} WHERE _local_id=? OR id=?`)
        .get(localId, localId) as Record<string, any> | undefined;

      const merged = { _deleted: 0, ...(existing || {}), ...sanitizedData, _local_id: localId, _synced: 0, _updated_at: now };
      const keys = Object.keys(merged);
      for (const k of keys) assertSafeIdentifier(k, 'column');
      const cols = keys.join(', ');
      const placeholders = keys.map(() => '?').join(', ');

      localDb.prepare(
        `INSERT OR REPLACE INTO ${table} (${cols}) VALUES (${placeholders})`
      ).run(...Object.values(merged).map(normalizeSqliteValue));

      localDb.prepare(
        `INSERT OR REPLACE INTO sync_queue(id, table_name, record_id, operation, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(uuidv4(), table, localId, operation, JSON.stringify(merged), now);

      return merged;
    }

    const keys = Object.keys(record);
    for (const k of keys) assertSafeIdentifier(k, 'column');
    const cols = keys.join(', ');
    const placeholders = keys.map(() => '?').join(', ');
    localDb.prepare(
      `INSERT OR REPLACE INTO ${table} (${cols}) VALUES (${placeholders})`
    ).run(...Object.values(record).map(normalizeSqliteValue));

    localDb.prepare(
      `INSERT OR REPLACE INTO sync_queue(id, table_name, record_id, operation, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(uuidv4(), table, localId, operation, JSON.stringify(record), now);

    return record;
  });

  return executeAtomic();
}
