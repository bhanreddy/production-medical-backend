import { AsyncLocalStorage } from 'node:async_hooks';
import { v4 as uuidv4 } from 'uuid';
import { localDb } from '../local-db';
import { localMutate as sqliteMutate } from './localMutate';
import {
  postgresQuery,
  withPostgresTransaction,
  localMutate as pgMutate,
} from './postgresDb';
import { AppError } from './appError';

import {
  BOOLEAN_COLUMNS,
  isUuid,
  normalizePgValueForCol,
  translateSqlForPostgres,
  translateSqlForSqlite,
} from './sqlTranslate';

export { BOOLEAN_COLUMNS, isUuid, translateSqlForPostgres };

const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/i;

export function isPostgresActive(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

export function joinIdOrLocal(uuidCol: string, targetIdCol: string, targetLocalCol: string): string {
  return isPostgresActive()
    ? `(${uuidCol} = ${targetIdCol} OR ${uuidCol}::text = ${targetLocalCol})`
    : `(${uuidCol} = ${targetIdCol} OR ${uuidCol} = ${targetLocalCol})`;
}

export function assertSafeIdentifier(name: string, kind: 'table' | 'column'): void {
  if (!IDENTIFIER_RE.test(name)) {
    throw new Error(`Unsafe SQL ${kind}: ${name}`);
  }
}

function normalizeSqliteParam(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

const sqliteTxStorage = new AsyncLocalStorage<{ depth: number }>();
let sqliteMutex: Promise<void> = Promise.resolve();

/**
 * Execute an atomic transaction on PostgreSQL (when DATABASE_URL is active)
 * or serialized BEGIN IMMEDIATE / SAVEPOINT transaction on SQLite offline/test DB.
 */
export async function withDbTransaction<T>(operation: () => Promise<T>): Promise<T> {
  if (isPostgresActive()) {
    return await withPostgresTransaction(operation);
  }

  const existing = sqliteTxStorage.getStore();
  if (existing) {
    const nextDepth = existing.depth + 1;
    const sp = `sp_repo_${nextDepth}`;
    localDb.exec(`SAVEPOINT ${sp}`);
    try {
      const result = await sqliteTxStorage.run({ depth: nextDepth }, operation);
      localDb.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (error) {
      localDb.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
      localDb.exec(`RELEASE SAVEPOINT ${sp}`);
      throw error;
    }
  }

  const prev = sqliteMutex;
  let release!: () => void;
  sqliteMutex = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;

  try {
    localDb.exec('BEGIN IMMEDIATE');
    try {
      const result = await sqliteTxStorage.run({ depth: 1 }, operation);
      localDb.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        localDb.exec('ROLLBACK');
      } catch {
        /* ignore rollback failure after error */
      }
      throw error;
    }
  } finally {
    release();
  }
}

export async function dbQuery<T = Record<string, any>>(
  sqlText: string,
  params: unknown[] = [],
): Promise<T[]> {
  if (isPostgresActive()) {
    const { sql, params: pgParams } = translateSqlForPostgres(sqlText, params);
    return await postgresQuery<T>(sql, pgParams);
  }
  const sqliteSql = translateSqlForSqlite(sqlText);
  return localDb.prepare(sqliteSql).all(...params.map(normalizeSqliteParam)) as T[];
}

export async function dbQueryOne<T = Record<string, any>>(
  sqlText: string,
  params: unknown[] = [],
): Promise<T | undefined> {
  const rows = await dbQuery<T>(sqlText, params);
  return rows[0];
}

export async function dbExecute(
  sqlText: string,
  params: unknown[] = [],
): Promise<{ changes: number }> {
  if (isPostgresActive()) {
    const { sql, params: pgParams } = translateSqlForPostgres(sqlText, params);
    const res = await postgresQuery<any>(sql, pgParams);
    return { changes: Number((res as any).count ?? res.length ?? 0) };
  }
  const sqliteSql = translateSqlForSqlite(sqlText);
  const info = localDb.prepare(sqliteSql).run(...params.map(normalizeSqliteParam));
  return { changes: info.changes };
}

export async function dbMutate({
  table,
  operation,
  data,
  whereScope,
}: {
  table: string;
  operation: 'INSERT' | 'UPDATE' | 'DELETE';
  data: Record<string, any>;
  whereScope?: Record<string, unknown>;
}): Promise<any> {
  assertSafeIdentifier(table, 'table');

  if (whereScope && (operation === 'UPDATE' || operation === 'DELETE')) {
    const targetId = data._local_id ?? data.id;
    if (!targetId) {
      throw new AppError(400, `Missing identifier for scoped ${operation} on ${table}`, 'MISSING_ID');
    }
    const scopeEntries = Object.entries(whereScope);
    for (const [k] of scopeEntries) assertSafeIdentifier(k, 'column');
    const scopeWhere = scopeEntries.map(([k]) => `${k} = ?`).join(' AND ');
    const scopeParams = scopeEntries.map(([, v]) => v);
    const existing = await dbQueryOne(
      `SELECT id, _local_id FROM ${table} WHERE (id = ? OR _local_id = ?) AND ${scopeWhere} AND _deleted = 0`,
      [targetId, targetId, ...scopeParams],
    );
    if (!existing) {
      throw new AppError(404, `${table} record not found`, 'NOT_FOUND');
    }
  }

  if (isPostgresActive()) {
    const normalized: Record<string, any> = {};
    for (const [k, v] of Object.entries(data)) {
      assertSafeIdentifier(k, 'column');
      if (v !== undefined) normalized[k] = normalizePgValueForCol(k, v);
    }
    return await pgMutate({ table, operation, data: normalized });
  }

  return sqliteMutate({ table, operation, data });
}

export async function dbUpsert({
  table,
  conflictColumns,
  data,
}: {
  table: string;
  conflictColumns: string[];
  data: Record<string, any>;
}): Promise<any> {
  assertSafeIdentifier(table, 'table');
  for (const col of conflictColumns) assertSafeIdentifier(col, 'column');

  const now = new Date().toISOString();
  const payload: Record<string, any> = {
    ...data,
    id: data.id || uuidv4(),
    _local_id: data._local_id || data.id || uuidv4(),
    updated_at: data.updated_at || now,
  };

  if (isPostgresActive()) {
    const clean: Record<string, any> = {};
    for (const [k, v] of Object.entries(payload)) {
      assertSafeIdentifier(k, 'column');
      if (v === undefined || ['_synced', '_updated_at', '_deleted'].includes(k)) continue;
      clean[k] = normalizePgValueForCol(k, v);
    }
    const cols = Object.keys(clean);
    const updateCols = cols.filter((c) => !conflictColumns.includes(c) && c !== 'id');
    const colList = cols.map((c) => `"${c}"`).join(', ');
    const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
    const conflictList = conflictColumns.map((c) => `"${c}"`).join(', ');
    const updateSet =
      updateCols.length > 0
        ? `DO UPDATE SET ${updateCols.map((c) => `"${c}" = EXCLUDED."${c}"`).join(', ')}`
        : 'DO NOTHING';
    const sqlStr = `INSERT INTO "${table}" (${colList}) VALUES (${placeholders}) ON CONFLICT (${conflictList}) ${updateSet} RETURNING *`;
    const rows = await postgresQuery<any>(sqlStr, cols.map((c) => clean[c]));
    return rows[0];
  }

  const sqlitePayload: Record<string, any> = {
    _deleted: 0,
    ...payload,
    _synced: 0,
    _updated_at: now,
  };
  const cols = Object.keys(sqlitePayload);
  for (const c of cols) assertSafeIdentifier(c, 'column');
  const updateCols = cols.filter((c) => !conflictColumns.includes(c) && c !== '_local_id');
  const colList = cols.join(', ');
  const placeholders = cols.map(() => '?').join(', ');
  const conflictList = conflictColumns.join(', ');
  const updateSet =
    updateCols.length > 0
      ? `DO UPDATE SET ${updateCols.map((c) => `${c} = excluded.${c}`).join(', ')}`
      : 'DO NOTHING';

  localDb
    .prepare(
      `INSERT INTO ${table} (${colList}) VALUES (${placeholders}) ON CONFLICT (${conflictList}) ${updateSet}`,
    )
    .run(...cols.map((c) => normalizeSqliteParam(sqlitePayload[c])));

  const whereMatch = conflictColumns.map((c) => `${c} = ?`).join(' AND ');
  return localDb
    .prepare(`SELECT * FROM ${table} WHERE ${whereMatch}`)
    .get(...conflictColumns.map((c) => normalizeSqliteParam(sqlitePayload[c])));
}
