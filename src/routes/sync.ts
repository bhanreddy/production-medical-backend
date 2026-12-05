import { Router, Request, Response, NextFunction } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { requireAuth } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import { enforcePlan } from '../middleware/planEnforcement';
import { auditLog } from '../services/auditLog';
import { assertSafeIdentifier, dbExecute, dbMutate, dbQuery, dbQueryOne, isPostgresActive, withDbTransaction } from '../lib/repo';
import {
  pushBodySchema,
  pullQuerySchema,
  verifyBodySchema,
  isValidSyncTable,
  isCriticalTable,
  validateBillingPayload,
} from '../schemas/sync.schema';

export const syncRouter = Router();
const syncWriteRole = requireRole('CASHIER', 'PHARMACIST', 'STORE_MANAGER', 'OWNER', 'ADMIN', 'SUPER_ADMIN');

/* ─── Column Exclusions ───────────────────────────────── */
const LOCAL_ONLY_COLUMNS = new Set([
  'id',
  '_synced',
  '_deleted',
  '_updated_at',
  'server_id',
  'last_modified',
]);

function cleanPayloadForDb(payload: Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (LOCAL_ONLY_COLUMNS.has(key)) continue;
    assertSafeIdentifier(key, 'column');
    cleaned[key] = value;
  }
  return cleaned;
}

/* ═══════════════════════════════════════════════════════
   POST /api/sync/push — Atomic batched push from offline clients
   ═══════════════════════════════════════════════════════ */
syncRouter.post('/push', requireAuth, syncWriteRole, enforcePlan, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = pushBodySchema.parse(req.body);
    const clinicId = req.user?.clinic_id;
    const userId = req.user!.id;

    if (!clinicId) {
      return res.status(400).json({
        success: false,
        error: 'No clinic associated with this account. Please complete registration or contact support.',
      });
    }

    const results: Array<{
      table: string;
      queue_id: string;
      status: 'ok' | 'conflict' | 'error';
      error?: string;
      server_id?: string;
      expected_version?: number;
    }> = [];

    let processedCount = 0;

    for (const batch of parsed.batches) {
      const { table, operations } = batch;

      if (!isValidSyncTable(table)) {
        for (const op of operations) {
          results.push({
            table,
            queue_id: op.queue_id,
            status: 'error',
            error: `Invalid sync table: ${table}`,
          });
        }
        continue;
      }

      assertSafeIdentifier(table, 'table');

      for (const op of operations) {
        try {
          const outcome = await withDbTransaction(async () => {
            const payload = cleanPayloadForDb(op.payload);
            payload.clinic_id = clinicId;

            if (isCriticalTable(table)) {
              const validation = validateBillingPayload(table, payload);
              if (!validation.valid) {
                return {
                  table,
                  queue_id: op.queue_id,
                  status: 'error' as const,
                  error: `Validation failed: ${validation.error}`,
                };
              }
            }

            const localId = String(payload._local_id || op.queue_id).trim();
            payload._local_id = localId;

            const existingRow = await dbQueryOne<any>(
              `SELECT * FROM ${table} WHERE _local_id = ? LIMIT 1 ${isPostgresActive() ? 'FOR UPDATE' : ''}`,
              [localId]
            );

            if (existingRow && existingRow.clinic_id && existingRow.clinic_id !== clinicId) {
              return {
                table,
                queue_id: op.queue_id,
                status: 'error' as const,
                error: 'Unauthorized: Record belongs to another clinic',
              };
            }

            const clientVersion = op.payload.sync_version !== undefined ? Number(op.payload.sync_version) : undefined;
            if (
              existingRow &&
              clientVersion !== undefined &&
              existingRow.sync_version !== undefined &&
              Number(existingRow.sync_version) !== clientVersion
            ) {
              try {
                await dbExecute(
                  isPostgresActive()
                    ? `INSERT INTO sync_conflicts (clinic_id, table_name, record_id, local_data, remote_data, conflict_type, resolution)
                       VALUES (?, ?, ?::uuid, ?::jsonb, ?::jsonb, 'VERSION_MISMATCH', 'MANUAL_PENDING')`
                    : `INSERT INTO sync_conflicts (id, clinic_id, table_name, record_id, local_data, remote_data, conflict_type, resolution)
                       VALUES (?, ?, ?, ?, ?, ?, 'VERSION_MISMATCH', 'MANUAL_PENDING')`,
                  isPostgresActive()
                    ? [clinicId, table, existingRow.id, JSON.stringify(payload), JSON.stringify(existingRow)]
                    : [uuidv4(), clinicId, table, existingRow.id || localId, JSON.stringify(payload), JSON.stringify(existingRow)]
                );
              } catch {
                /* ignore if sync_conflicts absent */
              }
              return {
                table,
                queue_id: op.queue_id,
                status: 'conflict' as const,
                server_id: existingRow.id || localId,
                expected_version: Number(existingRow.sync_version),
                error: 'Version conflict detected; conflict logged for review',
              };
            }

            if (op.op === 'INSERT') {
              const saved = existingRow
                ? existingRow
                : await dbMutate({
                    table,
                    operation: 'INSERT',
                    data: {
                      id: uuidv4(),
                      ...payload,
                    },
                  });

              await auditLog({
                clinicId,
                userId,
                action: 'CREATE',
                table,
                recordId: saved?.id,
                newData: payload,
              });

              return {
                table,
                queue_id: op.queue_id,
                status: 'ok' as const,
                server_id: saved?.id || localId,
              };
            } else if (op.op === 'UPDATE') {
              const saved = await dbMutate({
                table,
                operation: existingRow ? 'UPDATE' : 'INSERT',
                data: existingRow ? payload : { id: uuidv4(), ...payload },
              });

              await auditLog({
                clinicId,
                userId,
                action: 'UPDATE',
                table,
                recordId: saved?.id,
                newData: payload,
              });

              return {
                table,
                queue_id: op.queue_id,
                status: 'ok' as const,
                server_id: saved?.id || existingRow?.id || localId,
              };
            } else {
              // DELETE -> soft delete
              if (existingRow) {
                await dbMutate({
                  table,
                  operation: 'DELETE',
                  data: { _local_id: localId },
                });
              }

              await auditLog({
                clinicId,
                userId,
                action: 'DELETE',
                table,
                recordId: existingRow?.id,
                oldData: payload,
              });

              return {
                table,
                queue_id: op.queue_id,
                status: 'ok' as const,
                server_id: existingRow?.id,
              };
            }
          });

          results.push(outcome);
          if (outcome.status === 'ok') processedCount++;
        } catch (opError: any) {
          results.push({
            table,
            queue_id: op.queue_id,
            status: 'error',
            error: opError.message || 'Unknown error',
          });
        }
      }
    }

    res.json({
      success: true,
      processed: processedCount,
      results,
    });
  } catch (err) {
    next(err);
  }
});

/* ═══════════════════════════════════════════════════════
   GET /api/sync/pull — Delta pull with per-table (updated_at, id) cursors
   ═══════════════════════════════════════════════════════ */
syncRouter.get('/pull', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { since, tables: tablesStr } = pullQuerySchema.parse(req.query);
    const clinicId = req.user?.clinic_id;

    if (!clinicId) {
      return res.status(400).json({
        error: { message: 'No clinic associated with this account.', code: 'NO_CLINIC' },
      });
    }

    const requestedTables = tablesStr.split(',').map((t) => t.trim());
    const validTables = requestedTables.filter(isValidSyncTable);

    if (validTables.length === 0) {
      return res.status(400).json({
        error: { message: 'No valid tables specified', code: 'INVALID_TABLES' },
      });
    }

    let cursorMap: Record<string, { ts: string; id: string }> = {};
    if (typeof req.query.cursors === 'string') {
      try {
        cursorMap = JSON.parse(req.query.cursors);
      } catch {
        return res.status(400).json({ error: { message: 'Invalid cursors JSON', code: 'INVALID_CURSORS' } });
      }
    }

    const result: Record<string, unknown[]> = {};
    const nextCursors: Record<string, { ts: string; id: string }> = {};
    const minUuid = '00000000-0000-0000-0000-000000000000';

    await Promise.all(
      validTables.map(async (table) => {
        assertSafeIdentifier(table, 'table');
        const tsCol = isPostgresActive() ? 'updated_at' : 'COALESCE(updated_at, _updated_at)';
        const idCol = isPostgresActive() ? 'id::text' : 'COALESCE(id, _local_id)';
        const tableSince = cursorMap[table]?.ts || since;
        const tableLastId = cursorMap[table]?.id || minUuid;

        try {
          const rows = await dbQuery<any>(
            `SELECT * FROM ${table}
             WHERE clinic_id = ?
               AND (${tsCol} > ? OR (${tsCol} = ? AND ${idCol} > ?))
             ORDER BY ${tsCol} ASC, ${idCol} ASC
             LIMIT 1000`,
            [clinicId, tableSince, tableSince, tableLastId]
          );

          result[table] = rows;
          if (rows.length > 0) {
            const last = rows[rows.length - 1];
            nextCursors[table] = {
              ts: String(last.updated_at || last._updated_at || tableSince),
              id: String(last.id || last._local_id || minUuid),
            };
          } else {
            nextCursors[table] = { ts: tableSince, id: tableLastId };
          }
        } catch {
          result[table] = [];
          nextCursors[table] = { ts: tableSince, id: tableLastId };
        }
      })
    );

    res.json({
      tables: result,
      cursors: nextCursors,
      server_time: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
});

/* ═══════════════════════════════════════════════════════
   POST /api/sync/verify — Verify records exist on server
   ═══════════════════════════════════════════════════════ */
syncRouter.post('/verify', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { local_ids } = verifyBodySchema.parse(req.body);
    const clinicId = req.user?.clinic_id;
    if (!clinicId) {
      return res.status(400).json({ error: { message: 'Clinic assignment is required', code: 'NO_CLINIC' } });
    }

    const found = new Set<string>();
    const placeholders = local_ids.map(() => '?').join(',');

    for (const table of [
      'suppliers', 'customers', 'medicines', 'medicine_batches',
      'purchases', 'purchase_items', 'sales', 'sale_items',
      'expenses', 'shortbook', 'refill_reminders',
    ] as const) {
      try {
        const rows = await dbQuery<{ _local_id?: string }>(
          `SELECT _local_id FROM ${table} WHERE clinic_id = ? AND _local_id IN (${placeholders})`,
          [clinicId, ...local_ids]
        );
        for (const row of rows) {
          if (row._local_id) found.add(row._local_id);
        }
      } catch {
        /* continue */
      }
    }

    res.json({
      verified: local_ids.map((localId) => ({
        _local_id: localId,
        confirmed: found.has(localId),
      })),
    });
  } catch (err) {
    next(err);
  }
});

/* ═══════════════════════════════════════════════════════
   GET /api/sync/conflicts — List unresolved server-side conflicts
   ═══════════════════════════════════════════════════════ */
syncRouter.get('/conflicts', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const clinicId = req.user?.clinic_id;
    if (!clinicId) {
      return res.status(400).json({ error: { message: 'Clinic assignment is required', code: 'NO_CLINIC' } });
    }

    let conflicts: any[] = [];
    try {
      conflicts = await dbQuery(
        `SELECT * FROM sync_conflicts
         WHERE clinic_id = ? AND resolution = 'MANUAL_PENDING'
         ORDER BY created_at DESC LIMIT 100`,
        [clinicId]
      );
    } catch {
      conflicts = [];
    }

    res.json({ conflicts, count: conflicts.length });
  } catch (err) {
    next(err);
  }
});

export default syncRouter;
