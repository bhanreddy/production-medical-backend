import defaultSql from "../db";
const sql = defaultSql;
import { AsyncLocalStorage } from "node:async_hooks";
import { logger } from "./logger";

const transactions = new AsyncLocalStorage<{
  executor: typeof sql;
  afterCommit: Array<() => void>;
  beforeCommit: Array<() => void | Promise<void>>;
}>();
export async function withPostgresTransaction<T>(
  operation: () => Promise<T>,
): Promise<T> {
  if (transactions.getStore()) return operation();
  const callbacks: Array<() => void> = [];
  const beforeCommit: Array<() => void | Promise<void>> = [];
  const result = await sql.begin(async (tx) =>
    transactions.run(
      { executor: tx as unknown as typeof sql, afterCommit: callbacks, beforeCommit },
      async () => {
        const value = await operation();
        for (const callback of beforeCommit) await callback();
        return value;
      },
    ),
  );
  for (const callback of callbacks) {
    try {
      callback();
    } catch (error) {
      logger.error("Committed transaction: local projection update failed", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result as T;
}

/** Register a callback that runs inside the active PostgreSQL transaction before COMMIT. */
export function beforePostgresCommit(callback: () => void | Promise<void>): void {
  const transaction = transactions.getStore();
  if (transaction) transaction.beforeCommit.push(callback);
  else void callback();
}

/** Native PostgreSQL parameters, including bytea, without SQLite syntax rewriting. */
export async function postgresQuery<T = Record<string, any>>(query: string, params: any[] = []): Promise<T[]> {
  return await (transactions.getStore()?.executor || sql).unsafe(query, params) as unknown as T[];
}
export function afterPostgresCommit(callback: () => void): void {
  const transaction = transactions.getStore();
  if (transaction) transaction.afterCommit.push(callback);
  else callback();
}

import { v4 as uuidv4 } from "uuid";
import { normalizePgValueForCol, translateSqlForPostgres } from "./sqlTranslate";

/**
 * Standard query wrapper translating SQLite syntax to Postgres.
 */
export async function queryRaw<T = any>(
  queryStr: string,
  params: any[] = [],
): Promise<T[]> {
  const { sql: pgQuery, params: pgParams } = translateSqlForPostgres(queryStr, params);

  return (await (transactions.getStore()?.executor || sql).unsafe(
    pgQuery,
    pgParams,
  )) as T[];
}

const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/i;
function assertSafeIdentifier(name: string, kind: string): void {
  if (!IDENTIFIER_RE.test(name)) {
    throw new Error(`Unsafe SQL ${kind}: ${name}`);
  }
}

export async function queryAll<T = any>(
  table: string,
  whereClause: string = "",
  params: any[] = [],
): Promise<T[]> {
  assertSafeIdentifier(table, "table");
  let queryStr = `SELECT * FROM ${table} WHERE _deleted = 0`;
  if (whereClause) {
    queryStr += ` AND (${whereClause})`;
  }
  if (
    transactions.getStore() &&
    ["medicine_batches", "customers", "suppliers"].includes(table)
  )
    queryStr += " ORDER BY id FOR UPDATE";
  return await queryRaw<T>(queryStr, params);
}

export async function queryOne<T = any>(
  table: string,
  whereClause: string = "",
  params: any[] = [],
): Promise<T | undefined> {
  assertSafeIdentifier(table, "table");
  const rows = await queryAll<T>(table, whereClause, params);
  return rows[0];
}

export async function queryCount(
  table: string,
  whereClause: string = "",
  params: any[] = [],
): Promise<number> {
  assertSafeIdentifier(table, "table");
  let queryStr = `SELECT COUNT(*) as cnt FROM ${table} WHERE _deleted = 0`;
  if (whereClause) {
    queryStr += ` AND (${whereClause})`;
  }
  const rows = await queryRaw<any>(queryStr, params);
  return Number(rows[0]?.cnt || 0);
}

export async function localMutate({
  table,
  operation,
  data,
}: {
  table: string;
  operation: "INSERT" | "UPDATE" | "DELETE";
  data: Record<string, any>;
}) {
  assertSafeIdentifier(table, "table");
  const sql = transactions.getStore()?.executor || defaultSql;
  const localId = data._local_id || data.id || uuidv4();
  const now = new Date().toISOString();
  const uuidId =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      String(localId),
    )
      ? localId
      : null;

  if (operation === "DELETE") {
    await sql`
      UPDATE ${sql(table)}
      SET deleted_at = ${now}, updated_at = ${now}
      WHERE _local_id = ${localId} OR id = ${uuidId}
    `;
    return { _local_id: localId, _deleted: 1, deleted_at: now };
  }

  const payload: any = {};
  for (const [key, value] of Object.entries(data)) {
    assertSafeIdentifier(key, "column");
    if (value !== undefined) payload[key] = normalizePgValueForCol(key, value);
  }
  delete payload._synced;
  delete payload._updated_at;
  delete payload._deleted;

  payload._local_id = localId;
  payload.updated_at = now;

  if (operation === "INSERT") {
    const [inserted] = await sql<any[]>`
      INSERT INTO ${sql(table)} ${sql(payload)}
      RETURNING *
    `;
    return inserted;
  } else {
    // operation === 'UPDATE'
    const updatePayload = { ...payload };
    delete updatePayload._local_id; // Preserve primary identifier key column
    if (updatePayload.id === localId) {
      delete updatePayload.id;
    }

    const [updated] = await sql<any[]>`
      UPDATE ${sql(table)}
      SET ${sql(updatePayload)}
      WHERE _local_id = ${localId} OR id = ${uuidId}
      RETURNING *
    `;
    return updated;
  }
}

/** One round trip for a homogeneous set of rows, using the current transaction. */
export async function localInsertMany(table: string, rows: Record<string, any>[]) {
  if (!rows.length) return [];
  const executor = transactions.getStore()?.executor || defaultSql;
  const now = new Date().toISOString();
  const payloads = rows.map(row => {
    const payload: Record<string, any> = { ...row, _local_id: row._local_id || row.id || uuidv4(), updated_at: now };
    for (const key of Object.keys(payload)) {
      if (payload[key] === undefined || ['_synced', '_updated_at', '_deleted'].includes(key)) delete payload[key];
      else payload[key] = normalizePgValueForCol(key, payload[key]);
    }
    return payload;
  });
  const inserted = await executor<any[]>`
    INSERT INTO ${executor(table)} ${executor(payloads)} RETURNING *
  `;
  // RETURNING ordering is not a contract. Keep invoice lines in cart order.
  const byLocalId = new Map(inserted.map(row => [row._local_id, row]));
  return payloads.map(row => byLocalId.get(row._local_id));
}
