import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';

export function configureQaDatabaseEnv(): string {
  const database = process.env.TEST_DATABASE_URL;
  if (!database) {
    throw new Error('TEST_DATABASE_URL must be configured before running PostgreSQL integration suites');
  }
  const url = new URL(database);
  if (!['127.0.0.1', 'localhost'].includes(url.hostname) || !url.pathname.endsWith('_qa')) {
    throw new Error('PostgreSQL integration suites require a disposable local *_qa database');
  }
  process.env.DATABASE_URL = database;
  return database;
}

export const pgIntegrationEnabled = Boolean(process.env.TEST_DATABASE_URL);
export const integrationEnabled = pgIntegrationEnabled;

export interface TenantSeed {
  clinicId: string;
  orgId: string;
  storeId: string;
  userId: string;
  email: string;
  slug: string;
}

export async function seedPgTenant(
  sql: Sql<Record<string, unknown>>,
  opts: { role?: string; name?: string; seedOrgAndStore?: boolean } = {},
): Promise<TenantSeed> {
  const clinicId = randomUUID();
  const orgId = clinicId;
  const storeId = clinicId;
  const userId = randomUUID();
  const email = `${userId}@example.invalid`;
  const slug = `qa-${clinicId.slice(0, 8)}`;
  const role = opts.role || 'OWNER';
  const name = opts.name || `QA Store ${clinicId.slice(0, 8)}`;

  await sql`INSERT INTO auth.users(id, email) VALUES (${userId}, ${email}) ON CONFLICT (id) DO NOTHING`;
  await sql`
    INSERT INTO organizations(id, _local_id, legal_name, display_name, code, timezone, currency)
    VALUES (${orgId}, ${orgId}, ${name}, ${name}, ${slug}, 'Asia/Kolkata', 'INR')
    ON CONFLICT (id) DO NOTHING
  `;
  await sql`
    INSERT INTO clinics(id, _local_id, organization_id, name, slug, is_active)
    VALUES (${clinicId}, ${clinicId}, ${orgId}, ${name}, ${slug}, true)
  `;
  await sql`
    INSERT INTO users(id, _local_id, clinic_id, full_name, email, role, is_active)
    VALUES (${userId}, ${userId}, ${clinicId}, ${`Operator ${role}`}, ${email}, ${role}, true)
  `;

  if (opts.seedOrgAndStore !== false) {
    await sql`
      INSERT INTO stores(id, _local_id, organization_id, clinic_id, store_code, name, status, timezone)
      VALUES (${storeId}, ${storeId}, ${orgId}, ${clinicId}, ${slug}, ${name}, 'active', 'Asia/Kolkata')
      ON CONFLICT (id) DO NOTHING
    `;
    await sql`
      INSERT INTO user_organization_access(id, _local_id, user_id, organization_id, role, is_active)
      VALUES (${randomUUID()}, ${`${userId}:${orgId}`}, ${userId}, ${orgId}, ${role}, true)
      ON CONFLICT (user_id, organization_id) DO NOTHING
    `;
    await sql`
      INSERT INTO user_store_access(id, _local_id, user_id, organization_id, store_id, role, is_default, is_active)
      VALUES (${randomUUID()}, ${`${userId}:${storeId}`}, ${userId}, ${orgId}, ${storeId}, ${role}, true, true)
      ON CONFLICT (user_id, store_id) DO NOTHING
    `;
  }

  return { clinicId, orgId, storeId, userId, email, slug };
}

export async function cleanupPgTenant(
  sql: Sql<Record<string, unknown>>,
  tenant: TenantSeed,
): Promise<void> {
  const clinicAndOrgTables = [
    'supervisor_authorizations',
    'sale_commercial_snapshots',
    'sale_batch_allocations',
    'payment_transactions',
    'coupon_redemptions',
    'loyalty_transactions',
    'loyalty_accounts',
    'loyalty_programs',
    'coupons',
    'order_commercial_snapshots',
    'order_events',
    'order_fulfilment_items',
    'order_fulfilments',
    'order_items',
    'order_pick_pack_items',
    'order_package_items',
    'order_packages',
    'order_substitutions',
    'order_refunds',
    'orders',
    'dispensing_events',
    'prescription_items',
    'prescriptions',
    'patient_allergies',
    'doctors',
    'transfer_variance_resolutions',
    'transfer_variances',
    'transfer_receipt_items',
    'transfer_receipts',
    'transfer_package_items',
    'transfer_packages',
    'transfer_events',
    'stock_transfer_batch_allocations',
    'transfer_batch_allocations',
    'stock_transfer_items',
    'transfer_items',
    'stock_transfers',
    'inventory_bin_positions',
    'warehouse_bins',
    'warehouses',
    'purchase_match_results',
    'three_way_match_results',
    'supplier_payable_ledger',
    'purchase_invoice_items',
    'purchase_invoices',
    'supplier_payment_allocations',
    'supplier_payments',
    'goods_receipt_items',
    'goods_receipts',
    'purchase_order_versions',
    'purchase_order_items',
    'purchase_orders',
    'purchase_return_lines',
    'purchase_returns',
    'stocktake_counts',
    'stocktake_items',
    'stocktake_sessions',
    'inventory_reservations',
    'inventory_positions',
    'stock_ledger',
    'sale_items',
    'sales',
    'purchase_items',
    'medicine_batches',
    'purchases',
    'medicines',
    'suppliers',
    'customers',
    'whatsapp_broadcast_log',
    'background_jobs',
    'sync_conflicts',
    'sync_sessions',
    'subscription_invoices',
    'clinic_invoice_sequences',
    'clinic_subscriptions',
    'user_refresh_tokens',
    'terminals',
    'counters',
    'user_store_access',
    'user_organization_access',
    'stores',
  ];

  for (const table of clinicAndOrgTables) {
    await sql`DELETE FROM ${sql(table)} WHERE organization_id = ${tenant.orgId} OR clinic_id = ${tenant.clinicId}`.catch(() =>
      sql`DELETE FROM ${sql(table)} WHERE organization_id = ${tenant.orgId}`.catch(() =>
        sql`DELETE FROM ${sql(table)} WHERE clinic_id = ${tenant.clinicId}`.catch(() => {}),
      ),
    );
  }

  await sql`DELETE FROM users WHERE id = ${tenant.userId}`.catch(() => {});
  const [hasAudit] = await sql`SELECT 1 FROM audit_logs WHERE clinic_id = ${tenant.clinicId} LIMIT 1`.catch(() => []);
  if (!hasAudit) {
    await sql`DELETE FROM clinics WHERE id = ${tenant.clinicId}`.catch(() => {});
  }
  await sql`DELETE FROM organizations WHERE id = ${tenant.orgId}`.catch(() => {});
  await sql`DELETE FROM auth.users WHERE id = ${tenant.userId}`.catch(() => {});
}
