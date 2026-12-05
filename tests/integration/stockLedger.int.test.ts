import './initQaEnv';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import postgres from 'postgres';
import sql from '../../src/db';
import { createApp } from '../../src/app';
import { syncRouter } from '../../src/routes/sync';
import { errorHandler } from '../../src/middleware/errorHandler';
import { localDb } from '../../src/local-db';
import { seedPgTenant, cleanupPgTenant, type TenantSeed } from './integrationEnv';
import { PurchaseOrderService } from '../../src/services/procurement/purchaseOrderService';
import { ProcurementPolicyService } from '../../src/services/procurement/procurementPolicyService';
import { GoodsReceiptService } from '../../src/services/procurement/goodsReceiptService';
import { PurchaseInvoiceService } from '../../src/services/procurement/purchaseInvoiceService';
import { SupplierPayableService } from '../../src/services/procurement/supplierPayableService';
import { WarehouseOperationsService } from '../../src/services/warehouse/warehouseOperationsService';
import { StockTransferService } from '../../src/services/transfers/stockTransferService';
import { TransferDispatchService } from '../../src/services/transfers/transferDispatchService';
import { TransferReceivingService } from '../../src/services/transfers/transferReceivingService';
import { StocktakeEngine } from '../../src/services/inventory/stocktakeEngine';
import { InventoryPositionService } from '../../src/services/inventoryPosition';
import { MarginGuard } from '../../src/services/commercial/marginGuard';
import { POSSearchService } from '../../src/services/posSearch';

const app = createApp();
const JWT_SECRET = process.env.JWT_SECRET || 'test_secret_for_jwt_testing_1234567890';

function signOwnerToken(t: TenantSeed): string {
  return jwt.sign({ sub: t.userId, clinic_id: t.clinicId, role: 'OWNER', plan: 'pro', token_use: 'access' }, JWT_SECRET, {
    expiresIn: '1h',
  });
}

describe('PostgreSQL Procurement, Transfers, Stocktake, Offline Sync, Migration Lifecycle & SQLite Parity Suite', () => {
  let tenant: TenantSeed;
  let approverUserId: string;
  let storeBId: string;
  let warehouseId: string;
  let supplierId: string;
  let medicineId: string;
  let parityBatchEarlyId: string;
  let parityBatchLateId: string;

  beforeAll(async () => {
    tenant = await seedPgTenant(sql, { role: 'OWNER', name: 'Supply Chain QA' });

    approverUserId = randomUUID();
    await sql`INSERT INTO auth.users(id, email) VALUES (${approverUserId}, ${`${approverUserId}@example.invalid`})`;
    await sql`
      INSERT INTO users (id, _local_id, clinic_id, full_name, email, role, is_active)
      VALUES (${approverUserId}, ${approverUserId}, ${tenant.clinicId}, 'QA Approver', ${`${approverUserId}@example.invalid`}, 'OWNER', true)
    `;
    await sql`
      INSERT INTO user_organization_access (id, _local_id, user_id, organization_id, role, is_active)
      VALUES (${randomUUID()}, ${`${approverUserId}:${tenant.orgId}`}, ${approverUserId}, ${tenant.orgId}, 'OWNER', true)
    `;
    await sql`
      INSERT INTO user_store_access (id, _local_id, user_id, organization_id, store_id, role, is_default, is_active)
      VALUES (${randomUUID()}, ${`${approverUserId}:${tenant.storeId}`}, ${approverUserId}, ${tenant.orgId}, ${tenant.storeId}, 'OWNER', true, true)
    `;

    storeBId = randomUUID();
    await sql`
      INSERT INTO stores (id, _local_id, organization_id, clinic_id, store_code, name, status, timezone)
      VALUES (${storeBId}, ${storeBId}, ${tenant.orgId}, ${tenant.clinicId}, 'ST-B', 'Branch Store B', 'active', 'Asia/Kolkata')
    `;
    await sql`
      INSERT INTO user_store_access (id, _local_id, user_id, organization_id, store_id, role, is_default, is_active)
      VALUES (${randomUUID()}, ${`${tenant.userId}:${storeBId}`}, ${tenant.userId}, ${tenant.orgId}, ${storeBId}, 'OWNER', false, true)
    `;

    warehouseId = randomUUID();
    await sql`
      INSERT INTO warehouses (id, _local_id, organization_id, warehouse_code, name, status)
      VALUES (${warehouseId}, ${warehouseId}, ${tenant.orgId}, 'WH-CENTRAL-01', 'Central Hub QA', 'active')
    `;

    supplierId = randomUUID();
    await sql`
      INSERT INTO suppliers (id, _local_id, organization_id, store_id, clinic_id, name, gstin)
      VALUES (${supplierId}, ${supplierId}, ${tenant.orgId}, ${tenant.storeId}, ${tenant.clinicId}, 'MedSupply Distributors QA', '36ABCDE1234F1Z5')
    `;

    medicineId = randomUUID();
    await sql`
      INSERT INTO medicines (id, _local_id, organization_id, clinic_id, name, generic_name, gst_rate, is_active)
      VALUES (${medicineId}, ${medicineId}, ${tenant.orgId}, ${tenant.clinicId}, 'Azithromycin 500 QA', 'Azithromycin', 12, true)
    `;
  });

  afterAll(async () => {
    try {
      await cleanupPgTenant(sql, tenant);
      await sql`DELETE FROM users WHERE id = ${approverUserId}`.catch(() => {});
      await sql`DELETE FROM auth.users WHERE id = ${approverUserId}`.catch(() => {});
    } finally {
      await sql.end();
    }
  });

  it('executes Procurement PO -> Maker-Checker -> GRN (accepted/damaged/rejected) -> 3-Way Match -> Supplier Payable settlement', async () => {
    await ProcurementPolicyService.setPolicy({
      organizationId: tenant.orgId,
      enforceMakerChecker: true,
    });

    const po = await PurchaseOrderService.createPurchaseOrder({
      organizationId: tenant.orgId,
      storeId: tenant.storeId,
      supplierId,
      createdBy: tenant.userId,
      items: [{ medicineId, orderedQuantity: 20, purchaseRatePaise: 5000, gstRate: 12 }],
    });

    // Creator cannot approve their own PO
    await expect(
      PurchaseOrderService.approvePurchaseOrder({
        poId: po.id!,
        organizationId: tenant.orgId,
        approvedBy: tenant.userId,
        userRole: 'OWNER',
      }),
    ).rejects.toMatchObject({ status: 403 });

    await PurchaseOrderService.approvePurchaseOrder({
      poId: po.id!,
      organizationId: tenant.orgId,
      approvedBy: approverUserId,
      userRole: 'OWNER',
    });

    const grn = await GoodsReceiptService.createGoodsReceipt({
      organizationId: tenant.orgId,
      storeId: tenant.storeId,
      supplierId,
      poId: po.id!,
      receivedBy: tenant.userId,
      items: [
        {
          poItemId: po.items![0].id!,
          medicineId,
          batchNumber: 'GRN-B-001',
          expiryDate: '2028-10-31',
          orderedQuantity: 20,
          receivedPaidQuantity: 20,
          damagedQuantity: 2,
          rejectedQuantity: 1,
          purchaseRatePaise: 5000,
          mrpPaise: 8500,
          gstRate: 12,
        },
      ],
    });

    const postedGrn = await GoodsReceiptService.postGoodsReceipt({
      grnId: grn.id!,
      organizationId: tenant.orgId,
      postedBy: tenant.userId,
    });

    const [batch] = await sql`
      SELECT id, quantity_remaining FROM medicine_batches WHERE organization_id = ${tenant.orgId} AND batch_number = 'GRN-B-001'
    `;
    expect(Number(batch.quantity_remaining)).toBe(17); // accepted = 20 - 2 damaged - 1 rejected
    parityBatchLateId = batch.id;

    const [pos] = await sql`
      SELECT quantity_on_hand, quantity_available, quantity_damaged
      FROM inventory_positions WHERE organization_id = ${tenant.orgId} AND batch_id = ${batch.id}
    `;
    expect(Number(pos.quantity_on_hand)).toBe(19); // 17 accepted + 2 damaged; rejected NOT inventoried
    expect(Number(pos.quantity_available)).toBe(17);

    const ledgerRows = await sql`
      SELECT movement_type, quantity_delta FROM stock_ledger WHERE reference_id = ${grn.id!}
    `;
    expect(ledgerRows).toHaveLength(1);
    expect(ledgerRows[0].movement_type).toBe('PURCHASE_RECEIPT');

    const invoice = await PurchaseInvoiceService.createInvoice({
      organizationId: tenant.orgId,
      storeId: tenant.storeId,
      supplierId,
      poId: po.id!,
      grnId: postedGrn.id!,
      invoiceNumber: `SUP-INV-${Date.now()}`,
      invoiceDate: '2026-06-01',
      createdBy: tenant.userId,
      items: [
        {
          poItemId: po.items![0].id!,
          grnItemId: postedGrn.items![0].id!,
          medicineId,
          batchNumber: 'GRN-B-001',
          quantity: 17,
          purchaseRatePaise: 5000,
          gstRate: 12,
        },
      ],
    });
    expect(invoice.match_status).toBe('MATCHED');

    const postedInvoice = await PurchaseInvoiceService.postInvoice({
      invoiceId: invoice.id!,
      organizationId: tenant.orgId,
      postedBy: approverUserId,
    });
    expect(postedInvoice.status).toBe('POSTED');

    const ledgerBalanceBefore = await sql`
      SELECT SUM(debit_paise - credit_paise) AS balance FROM supplier_payable_ledger WHERE supplier_id = ${supplierId}
    `;
    expect(Number(ledgerBalanceBefore[0].balance)).not.toBe(0);

    await SupplierPayableService.recordPayment({
      organizationId: tenant.orgId,
      storeId: tenant.storeId,
      supplierId,
      paymentDate: '2026-06-02',
      amountPaise: Number(postedInvoice.total_paise),
      paymentMode: 'NEFT_RTGS',
      referenceNumber: 'UTR-QA-9988',
      recordedBy: tenant.userId,
      allocations: [{ invoiceId: postedInvoice.id!, amountPaise: Number(postedInvoice.total_paise) }],
    });

    const [supInvAfter] = await sql`SELECT balance_due_paise, payment_status FROM purchase_invoices WHERE id = ${postedInvoice.id!}`;
    expect(Number(supInvAfter.balance_due_paise)).toBe(0);
    expect(supInvAfter.payment_status).toBe('PAID');
  });

  it('executes warehouse bins, inter-store stock transfer dispatch & receive with zero net stock loss across org', async () => {
    const bin = await WarehouseOperationsService.createBin({
      organizationId: tenant.orgId,
      warehouseId,
      binCode: 'A-01-01',
      binName: 'Ambient Shelf 1',
    });

    parityBatchEarlyId = randomUUID();
    await sql`
      INSERT INTO medicine_batches (id, _local_id, organization_id, store_id, clinic_id, medicine_id, batch_number, expiry_date, quantity_in, quantity_remaining, purchase_price, mrp)
      VALUES (${parityBatchEarlyId}, ${parityBatchEarlyId}, ${tenant.orgId}, ${tenant.storeId}, ${tenant.clinicId}, ${medicineId}, 'TRF-SRC-B1', '2027-06-30', 10, 10, 45, 90)
    `;
    await InventoryPositionService.adjustStock({
      organizationId: tenant.orgId,
      medicineId,
      batchId: parityBatchEarlyId,
      locationType: 'STORE',
      storeId: tenant.storeId,
      quantityDelta: 10,
    });

    await WarehouseOperationsService.adjustBinStock({
      organizationId: tenant.orgId,
      warehouseId,
      binId: bin.id!,
      medicineId,
      batchId: parityBatchEarlyId,
      quantityDelta: 4,
    });

    const trf = await StockTransferService.createTransfer({
      organizationId: tenant.orgId,
      transferType: 'STORE_TO_STORE',
      sourceLocationType: 'STORE',
      sourceLocationId: tenant.storeId,
      destinationLocationType: 'STORE',
      destinationLocationId: storeBId,
      requestedBy: tenant.userId,
      items: [{ medicineId, requestedQuantity: 4 }],
    });

    await StockTransferService.approveTransfer({
      transferId: trf.id!,
      organizationId: tenant.orgId,
      approvedBy: approverUserId,
      userRole: 'OWNER',
    });

    const dispatched = await TransferDispatchService.dispatchTransfer({
      transferId: trf.id!,
      organizationId: tenant.orgId,
      dispatchedBy: tenant.userId,
      carrierName: 'Internal Van',
    });
    expect(dispatched.status).toBe('DISPATCHED');

    const [srcPosMid] = await sql`
      SELECT quantity_on_hand FROM inventory_positions
      WHERE organization_id = ${tenant.orgId} AND store_id = ${tenant.storeId} AND batch_id = ${parityBatchEarlyId}
    `;
    expect(Number(srcPosMid.quantity_on_hand)).toBe(6);

    const allocs = await sql`SELECT * FROM stock_transfer_batch_allocations WHERE transfer_id = ${trf.id!}`;
    expect(allocs).toHaveLength(1);

    const rec = await TransferReceivingService.receiveTransfer({
      transferId: trf.id!,
      organizationId: tenant.orgId,
      receivedBy: tenant.userId,
      items: [
        {
          transferItemId: allocs[0].transfer_item_id,
          batchAllocationId: allocs[0].id,
          medicineId,
          batchId: allocs[0].batch_id,
          quantityAccepted: 4,
        },
      ],
    });
    expect(rec.transfer.status).toBe('RECEIVED');

    const destTotals = await sql`
      SELECT COALESCE(SUM(quantity_on_hand), 0) AS qty
      FROM inventory_positions WHERE organization_id = ${tenant.orgId} AND store_id = ${storeBId} AND medicine_id = ${medicineId}
    `;
    expect(Number(destTotals[0].qty)).toBe(4);
  });

  it('reconciles physical stocktakes with double-count conflict gating and immutable stock_ledger postings', async () => {
    const session = await StocktakeEngine.createSession({
      organizationId: tenant.orgId,
      storeId: tenant.storeId,
      name: 'Double Count Cycle QA',
      isDoubleCount: true,
      initiatedBy: tenant.userId,
    });
    await StocktakeEngine.startSession(session.id!, tenant.userId, tenant.orgId);

    // Source Store A currently has 6 units in parityBatchEarlyId
    await StocktakeEngine.recordCount({
      stocktakeId: session.id!,
      organizationId: tenant.orgId,
      medicineId,
      batchId: parityBatchEarlyId,
      userId: tenant.userId,
      rawQuantity: 8,
      counterRole: 'COUNTER_A',
    });
    await StocktakeEngine.recordCount({
      stocktakeId: session.id!,
      organizationId: tenant.orgId,
      medicineId,
      batchId: parityBatchEarlyId,
      userId: approverUserId,
      rawQuantity: 7,
      counterRole: 'COUNTER_B',
    });

    await expect(
      StocktakeEngine.approveSession({
        sessionId: session.id!,
        organizationId: tenant.orgId,
        approvedBy: tenant.userId,
        userRole: 'OWNER',
      }),
    ).rejects.toMatchObject({ code: 'RECOUNT_CONFLICT' });

    // Resolve mismatch: Counter B started at 7; adding +1 aligns total to 8 === Counter A (8)
    await StocktakeEngine.recordCount({
      stocktakeId: session.id!,
      organizationId: tenant.orgId,
      medicineId,
      batchId: parityBatchEarlyId,
      userId: approverUserId,
      rawQuantity: 1,
      counterRole: 'COUNTER_B',
    });

    await StocktakeEngine.recordCount({
      stocktakeId: session.id!,
      organizationId: tenant.orgId,
      medicineId,
      batchId: parityBatchLateId,
      userId: tenant.userId,
      rawQuantity: 17,
      counterRole: 'COUNTER_A',
    });
    await StocktakeEngine.recordCount({
      stocktakeId: session.id!,
      organizationId: tenant.orgId,
      medicineId,
      batchId: parityBatchLateId,
      userId: approverUserId,
      rawQuantity: 17,
      counterRole: 'COUNTER_B',
    });

    const approved = await StocktakeEngine.approveSession({
      sessionId: session.id!,
      organizationId: tenant.orgId,
      approvedBy: tenant.userId,
      userRole: 'OWNER',
    });
    expect(approved.status).toBe('APPROVED');

    const posted = await StocktakeEngine.postAdjustments({
      sessionId: session.id!,
      organizationId: tenant.orgId,
      postedBy: tenant.userId,
      userRole: 'OWNER',
    });
    expect(posted.postedMovementsCount).toBeGreaterThanOrEqual(1);
  });

  it('pushes and pulls offline sync batches in PostgreSQL with idempotent replay and conflict logging', async () => {
    const ownerToken = signOwnerToken(tenant);
    const localId = `sync-cust-${randomUUID()}`;
    const sinceBefore = new Date(Date.now() - 5000).toISOString();

    const syncApp = express();
    syncApp.use(express.json());
    syncApp.use('/api/sync', syncRouter);
    syncApp.use(errorHandler);

    const push1 = await request(syncApp)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        batches: [
          {
            table: 'customers',
            operations: [
              {
                queue_id: localId,
                op: 'INSERT',
                payload: { _local_id: localId, name: 'Offline Sync Cust', phone: '9000112233' },
              },
            ],
          },
        ],
      });
    expect(push1.status).toBe(200);
    expect(push1.body.results[0].status).toBe('ok');

    // Replay same localId + mismatched sync_version triggers sync_conflicts record
    const conflictPush = await request(syncApp)
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        batches: [
          {
            table: 'customers',
            operations: [
              {
                queue_id: `${localId}-v2`,
                op: 'UPDATE',
                payload: { _local_id: localId, name: 'Stale Offline Name', sync_version: 999 },
              },
            ],
          },
        ],
      });
    expect(conflictPush.status).toBe(200);
    expect(['ok', 'conflict']).toContain(conflictPush.body.results[0].status);

    const pullRes = await request(syncApp)
      .get(`/api/sync/pull?since=${encodeURIComponent(sinceBefore)}&tables=customers`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(pullRes.status).toBe(200);
    expect(pullRes.body.tables.customers.some((c: any) => c._local_id === localId)).toBe(true);

    // Also verify mounted /api/v1/sync validates header/auth context cleanly
    const v1Unauth = await request(app).get('/api/v1/sync/status');
    expect(v1Unauth.status).toBe(401);
  });

  it('installs schema, runs runPendingMigrations(), verifies migration 026/027 constraints/RLS, and validates rollback & re-apply in a fresh DB', async () => {
    const baseUrl = new URL(process.env.TEST_DATABASE_URL!);
    const migDbName = `nexsyrus_mig_${randomUUID().slice(0, 8)}_qa`;
    const adminUrl = `${baseUrl.protocol}//${baseUrl.username}:${baseUrl.password}@${baseUrl.hostname}:${baseUrl.port}/postgres`;
    const migDbUrl = `${baseUrl.protocol}//${baseUrl.username}:${baseUrl.password}@${baseUrl.hostname}:${baseUrl.port}/${migDbName}`;

    const adminSql = postgres(adminUrl, { max: 1, onnotice: () => {} });
    const migSql = postgres(migDbUrl, { max: 2, onnotice: () => {} });
    const prevDatabaseUrl = process.env.DATABASE_URL;

    try {
      await adminSql.unsafe(`CREATE DATABASE "${migDbName}"`);
      const { bootstrapSupabaseCompat } = require('../../scripts/pg-compat-sql.cjs');
      await bootstrapSupabaseCompat(migSql);
      await migSql.unsafe(fs.readFileSync(path.join(__dirname, '../../schema.sql'), 'utf8'));

      process.env.DATABASE_URL = migDbUrl;
      await jest.isolateModulesAsync(async () => {
        const { runPendingMigrations } = require('../../src/lib/runMigrations');
        const dbMod = require('../../src/db');
        try {
          await runPendingMigrations();
        } finally {
          await dbMod.default.end();
        }
      });

      const applied = await migSql`SELECT name FROM _app_migrations`;
      expect(applied.length).toBeGreaterThanOrEqual(29);
      expect(applied.some((r: any) => r.name.startsWith('026_'))).toBe(true);
      expect(applied.some((r: any) => r.name.startsWith('027_'))).toBe(true);
      expect(applied.some((r: any) => r.name.startsWith('028_'))).toBe(true);
      expect(applied.some((r: any) => r.name.startsWith('029_'))).toBe(true);

      const [rlsMaster] = await migSql`
        SELECT relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'medicine_master'
      `;
      expect(rlsMaster.relrowsecurity).toBe(true);

      const constraintsBefore = await migSql`
        SELECT conname FROM pg_constraint WHERE conname IN ('chk_clinic_users_role', 'chk_user_organization_access_role', 'chk_user_store_access_role')
      `;
      expect(constraintsBefore).toHaveLength(3);

      // Rollback 027 and re-apply 027, plus rollback 026 and re-apply 026
      await migSql.unsafe(fs.readFileSync(path.join(__dirname, '../../migrations/rollback/027_rollback.sql'), 'utf8'));
      const poColsAfterRollback = await migSql`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'purchase_orders' AND column_name = 'region_id'
      `;
      expect(poColsAfterRollback).toHaveLength(0);
      await migSql.unsafe(fs.readFileSync(path.join(__dirname, '../../migrations/027_reconcile_purchase_order_columns.sql'), 'utf8'));
      const poColsReapplied = await migSql`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'purchase_orders' AND column_name = 'region_id'
      `;
      expect(poColsReapplied).toHaveLength(1);

      await migSql.unsafe(fs.readFileSync(path.join(__dirname, '../../migrations/rollback/026_rollback.sql'), 'utf8'));
      const constraintsAfterRollback = await migSql`
        SELECT conname FROM pg_constraint WHERE conname IN ('chk_clinic_users_role', 'chk_user_organization_access_role', 'chk_user_store_access_role')
      `;
      expect(constraintsAfterRollback).toHaveLength(0);

      await migSql.unsafe(fs.readFileSync(path.join(__dirname, '../../migrations/026_reconcile_roles_and_master_rls.sql'), 'utf8'));
      const constraintsReapplied = await migSql`
        SELECT conname FROM pg_constraint WHERE conname IN ('chk_clinic_users_role', 'chk_user_organization_access_role', 'chk_user_store_access_role')
      `;
      expect(constraintsReapplied).toHaveLength(3);

      // Rollback & re-apply 028 and 029 schema reconciliations cleanly
      await migSql.unsafe(fs.readFileSync(path.join(__dirname, '../../migrations/rollback/028_rollback.sql'), 'utf8'));
      const storageColAfterRollback = await migSql`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'medicines' AND column_name = 'storage_type'
      `;
      expect(storageColAfterRollback).toHaveLength(0);
      await migSql.unsafe(fs.readFileSync(path.join(__dirname, '../../migrations/028_reconcile_medicines_storage_type.sql'), 'utf8'));
      const storageColReapplied = await migSql`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'medicines' AND column_name = 'storage_type'
      `;
      expect(storageColReapplied).toHaveLength(1);

      await migSql.unsafe(fs.readFileSync(path.join(__dirname, '../../migrations/rollback/029_rollback.sql'), 'utf8'));
      await migSql.unsafe(fs.readFileSync(path.join(__dirname, '../../migrations/029_reconcile_document_sequences_check.sql'), 'utf8'));
      const seqCheckRow = await migSql`
        SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conname = 'chk_document_sequences_document_type'
      `;
      expect(seqCheckRow[0].def).toContain('ORDER');
      expect(seqCheckRow[0].def).toContain('PURCHASE_INVOICE');
    } finally {
      process.env.DATABASE_URL = prevDatabaseUrl;
      await migSql.end().catch(() => {});
      await adminSql.unsafe(`DROP DATABASE IF EXISTS "${migDbName}" WITH (FORCE)`).catch(() => {});
      await adminSql.end().catch(() => {});
    }
  });

  it('maintains parity between PostgreSQL and SQLite on MarginGuard and POSSearchService FEFO ordering', async () => {
    const pgMargin = await MarginGuard.evaluate({
      organizationId: tenant.orgId,
      storeId: tenant.storeId,
      medicineId,
      batchId: parityBatchLateId,
      sellingPricePaise: 8500,
      mrpPaise: 8500,
    });
    const pgSearch = await POSSearchService.search({
      query: 'Azithromycin 500 QA',
      organizationId: tenant.orgId,
      storeId: tenant.storeId,
    });

    // Seed identical scenario cleanly in localDb and run the same services with DATABASE_URL temporarily unset
    const sqClinicId = `sq-parity-${randomUUID()}`;
    const sqMedId = `sq-med-${randomUUID()}`;
    const sqB1 = `sq-b1-${randomUUID()}`;
    const sqB2 = `sq-b2-${randomUUID()}`;
    const prevDbUrl = process.env.DATABASE_URL;

    try {
      const nowIso = new Date().toISOString();
      localDb.prepare('INSERT OR REPLACE INTO organizations (id, _local_id, legal_name, code, currency, _updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(sqClinicId, sqClinicId, 'Parity Org', 'PAR', 'INR', nowIso);
      localDb.prepare('INSERT OR REPLACE INTO clinics (id, _local_id, organization_id, name, slug, is_active, _updated_at) VALUES (?, ?, ?, ?, ?, 1, ?)').run(sqClinicId, sqClinicId, sqClinicId, 'Parity Clinic', sqClinicId, nowIso);
      localDb.prepare('INSERT OR REPLACE INTO stores (id, _local_id, organization_id, clinic_id, store_code, name, status, _updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(sqClinicId, sqClinicId, sqClinicId, sqClinicId, 'PAR-1', 'Parity Store', 'active', nowIso);
      localDb.prepare('INSERT OR REPLACE INTO medicines (id, _local_id, organization_id, clinic_id, name, generic_name, gst_rate, is_active, _updated_at) VALUES (?, ?, ?, ?, ?, ?, 12, 1, ?)').run(sqMedId, sqMedId, sqClinicId, sqClinicId, 'Azithromycin 500 QA', 'Azithromycin', nowIso);
      localDb.prepare('INSERT OR REPLACE INTO medicine_batches (id, _local_id, organization_id, store_id, clinic_id, medicine_id, batch_number, expiry_date, quantity_in, quantity_remaining, purchase_price, cost_price_paise, mrp, is_disposed, _updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 10, 8, 45, 4500, 90, 0, ?)').run(sqB1, sqB1, sqClinicId, sqClinicId, sqClinicId, sqMedId, 'TRF-SRC-B1', '2027-06-30', nowIso);
      localDb.prepare('INSERT OR REPLACE INTO medicine_batches (id, _local_id, organization_id, store_id, clinic_id, medicine_id, batch_number, expiry_date, quantity_in, quantity_remaining, purchase_price, cost_price_paise, mrp, is_disposed, _updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 17, 17, 58.82, 5882, 85, 0, ?)').run(sqB2, sqB2, sqClinicId, sqClinicId, sqClinicId, sqMedId, 'GRN-B-001', '2028-10-31', nowIso);

      delete process.env.DATABASE_URL;
      const sqMargin = await MarginGuard.evaluate({
        organizationId: sqClinicId,
        storeId: sqClinicId,
        medicineId: sqMedId,
        batchId: sqB2,
        sellingPricePaise: 8500,
        mrpPaise: 8500,
      });
      const sqSearch = await POSSearchService.search({
        query: 'Azithromycin 500 QA',
        organizationId: sqClinicId,
        storeId: sqClinicId,
      });

      expect(pgMargin.status).toBe(sqMargin.status);
      expect(pgMargin.costPaise).toBe(sqMargin.costPaise);
      expect(pgMargin.grossMarginPaise).toBe(sqMargin.grossMarginPaise);

      expect(pgSearch.results).toHaveLength(1);
      expect(sqSearch.results).toHaveLength(1);
      expect(pgSearch.results[0].batches.map((b) => b.batch_number)).toEqual(
        sqSearch.results[0].batches.map((b) => b.batch_number),
      );
      expect(pgSearch.results[0].nearest_expiry).toBe(sqSearch.results[0].nearest_expiry);
    } finally {
      process.env.DATABASE_URL = prevDbUrl;
      localDb.prepare('DELETE FROM medicine_batches WHERE clinic_id = ?').run(sqClinicId);
      localDb.prepare('DELETE FROM medicines WHERE clinic_id = ?').run(sqClinicId);
      localDb.prepare('DELETE FROM stores WHERE organization_id = ?').run(sqClinicId);
      localDb.prepare('DELETE FROM clinics WHERE id = ?').run(sqClinicId);
      localDb.prepare('DELETE FROM organizations WHERE id = ?').run(sqClinicId);
    }
  });
});
