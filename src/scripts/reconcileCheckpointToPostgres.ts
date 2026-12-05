import 'dotenv/config';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import sql from '../db';
import { postgresQuery, withPostgresTransaction } from '../lib/postgresDb';
import { BOOLEAN_COLUMNS, assertSafeIdentifier, isUuid } from '../lib/repo';
import { logger } from '../lib/logger';

// Dependency-ordered tables so parent entities precede child entities during replay
const RECONCILE_TABLE_ORDER = [
  'organizations',
  'clinics',
  'regions',
  'stores',
  'warehouses',
  'counters',
  'terminals',
  'users',
  'user_organization_access',
  'user_store_access',
  'medicines',
  'suppliers',
  'customers',
  'medicine_batches',
  'inventory_positions',
  'doctors',
  'prescriptions',
  'prescription_items',
  'dispensing_events',
  'patient_allergies',
  'safety_warning_events',
  'substitution_events',
  'price_books',
  'price_book_scopes',
  'price_book_items',
  'customer_groups',
  'customer_group_members',
  'customer_memberships',
  'promotions',
  'promotion_targets',
  'promotion_rewards',
  'coupons',
  'loyalty_programs',
  'loyalty_accounts',
  'supplier_schemes',
  'purchase_requisitions',
  'purchase_requisition_items',
  'purchase_orders',
  'purchase_order_items',
  'goods_receipts',
  'goods_receipt_items',
  'purchase_invoices',
  'purchase_invoice_items',
  'purchase_returns',
  'purchase_return_items',
  'debit_notes',
  'supplier_payable_ledger',
  'supplier_payments',
  'warehouse_bins',
  'inventory_bin_positions',
  'stock_transfers',
  'stock_transfer_items',
  'stock_transfer_batch_allocations',
  'transfer_packages',
  'transfer_package_items',
  'transfer_receipts',
  'transfer_receipt_items',
  'transfer_variances',
  'transfer_events',
  'customer_addresses',
  'orders',
  'order_items',
  'order_fulfilments',
  'order_fulfilment_items',
  'order_packages',
  'order_events',
  'sales',
  'sale_items',
  'sale_batch_allocations',
  'payment_transactions',
  'sale_commercial_snapshots',
  'promotion_applications',
  'coupon_redemptions',
  'loyalty_transactions',
  'stock_ledger',
  'supervisor_authorizations',
  'parked_sales',
  'stocktake_sessions',
  'stocktake_items',
  'stocktake_counts',
  'inventory_reservations',
  'inventory_alerts',
  'product_recalls',
  'recall_tasks',
] as const;

export async function reconcileCheckpointToPostgres(options: { dryRun?: boolean } = {}) {
  const dryRun = Boolean(options.dryRun);
  const summary: Record<string, { inspected: number; inserted: number; skippedExisting: number }> = {};

  const [{ tbl }] = await postgresQuery<{ tbl: string | null }>(
    `SELECT to_regclass('public.app_runtime_checkpoints')::text AS tbl`
  );
  if (!tbl) {
    logger.info('No app_runtime_checkpoints table found; nothing to reconcile.');
    return { status: 'no_checkpoint_table', summary };
  }

  const checkpoints = await postgresQuery<{ name: string; image: Buffer; revision: number }>(
    `SELECT name, image, revision FROM app_runtime_checkpoints ORDER BY updated_at DESC LIMIT 1`
  );
  if (!checkpoints.length || !checkpoints[0].image) {
    logger.info('No checkpoint rows present in app_runtime_checkpoints; nothing to reconcile.');
    return { status: 'empty', summary };
  }

  const decompressed = gunzipSync(checkpoints[0].image, { maxOutputLength: 256 * 1024 * 1024 });
  const tmpFile = path.join(os.tmpdir(), `nexsyrus-ckpt-${Date.now()}.sqlite`);
  fs.writeFileSync(tmpFile, decompressed);

  try {
    const sqlite = new Database(tmpFile, { readonly: true });
    try {
      const pgColsCache = new Map<string, Set<string>>();
      const getPgCols = async (table: string): Promise<Set<string>> => {
        if (pgColsCache.has(table)) return pgColsCache.get(table)!;
        const rows = await postgresQuery<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
          [table]
        );
        const cols = new Set(rows.map((r) => r.column_name));
        pgColsCache.set(table, cols);
        return cols;
      };

      await withPostgresTransaction(async () => {
        for (const table of RECONCILE_TABLE_ORDER) {
          assertSafeIdentifier(table, 'table');
          const sqliteTableExists = sqlite
            .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
            .get(table);
          if (!sqliteTableExists) continue;

          const pgCols = await getPgCols(table);
          if (pgCols.size === 0) continue;

          const sqliteRows = sqlite.prepare(`SELECT * FROM ${table}`).all() as Record<string, any>[];
          const tableStats = { inspected: sqliteRows.length, inserted: 0, skippedExisting: 0 };

          for (const row of sqliteRows) {
            const pk = row.id && isUuid(String(row.id)) ? String(row.id) : null;
            const localId = row._local_id ? String(row._local_id) : pk;
            if (!pk && !localId) continue;

            const existing = await postgresQuery<{ id: string }>(
              `SELECT id::text FROM ${table} WHERE ($1::text IS NOT NULL AND id::text = $1) OR ($2::text IS NOT NULL AND _local_id = $2) LIMIT 1`,
              [pk, localId]
            );
            if (existing.length > 0) {
              tableStats.skippedExisting++;
              continue;
            }

            if (dryRun) {
              tableStats.inserted++;
              continue;
            }

            const entries: Array<[string, unknown]> = [];
            for (const [col, val] of Object.entries(row)) {
              if (!pgCols.has(col)) continue;
              if (col === 'id' && val && !isUuid(String(val))) continue;
              assertSafeIdentifier(col, 'column');
              let normalized: unknown = val;
              if (BOOLEAN_COLUMNS.has(col.toLowerCase())) {
                normalized = val === 1 || val === '1' || val === true || val === 'true';
              }
              entries.push([col, normalized]);
            }

            if (pgCols.has('deleted_at') && row._deleted === 1 && !entries.some(([c]) => c === 'deleted_at')) {
              entries.push(['deleted_at', row._updated_at || new Date().toISOString()]);
            }

            if (entries.length === 0) continue;
            const colsSql = entries.map(([c]) => `"${c}"`).join(', ');
            const paramsSql = entries.map((_, idx) => `$${idx + 1}`).join(', ');
            await postgresQuery(
              `INSERT INTO ${table} (${colsSql}) VALUES (${paramsSql}) ON CONFLICT DO NOTHING`,
              entries.map(([, v]) => (v === undefined ? null : v))
            );
            tableStats.inserted++;
          }

          summary[table] = tableStats;
        }
      });
    } finally {
      sqlite.close();
    }
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      /* ignore temp cleanup failure */
    }
  }

  return { status: dryRun ? 'dry_run_complete' : 'reconciled', checkpointName: checkpoints[0].name, summary };
}

if (require.main === module) {
  const dryRun = process.argv.includes('--dry-run');
  reconcileCheckpointToPostgres({ dryRun })
    .then((res) => {
      console.log(JSON.stringify(res, null, 2));
      return sql.end();
    })
    .catch(async (err) => {
      console.error('Checkpoint reconciliation failed:', err);
      await sql.end();
      process.exit(1);
    });
}
