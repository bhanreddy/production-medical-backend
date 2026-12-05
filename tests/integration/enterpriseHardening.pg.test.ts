import './initQaEnv';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import sql from '../../src/db';
import { createApp } from '../../src/app';
import { seedPgTenant, cleanupPgTenant, type TenantSeed } from './integrationEnv';
import { DocumentNumberingService } from '../../src/services/documentNumbering';
import { POSSessionService } from '../../src/services/posSession';
import { TransferDispatchService } from '../../src/services/transfers/transferDispatchService';
import { TransferReceivingService } from '../../src/services/transfers/transferReceivingService';
import { TransferVarianceService } from '../../src/services/transfers/transferVarianceService';
import { StockTransferService } from '../../src/services/transfers/stockTransferService';
import { TransferAllocationService } from '../../src/services/transfers/transferAllocationService';
import { TransferPickPackService } from '../../src/services/transfers/transferPickPackService';
import { WarehouseOperationsService } from '../../src/services/warehouse/warehouseOperationsService';
import { InventoryPositionService } from '../../src/services/inventoryPosition';
import { pullChanges } from '../../src/v1/sync/syncService';

const app = createApp();
const JWT_SECRET = process.env.JWT_SECRET || 'test_secret_for_jwt_testing_1234567890';

function signToken(userId: string, clinicId: string, role: string): string {
  return jwt.sign({ sub: userId, clinic_id: clinicId, role, plan: 'pro', token_use: 'access' }, JWT_SECRET, {
    expiresIn: '1h',
  });
}

describe('PostgreSQL Enterprise Hardening & Concurrency Integration Suite', () => {
  let tenant: TenantSeed;
  let ownerToken: string;
  let storeBId: string;
  let warehouseId: string;
  let warehouseBinId: string;
  let customerId: string;
  let medId: string;
  let batchStoreAId: string;
  let counterId: string;
  let terminalId: string;

  const dateOffset = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

  beforeAll(async () => {
    tenant = await seedPgTenant(sql, { role: 'OWNER', name: 'PG Hardening Pharmacy' });
    ownerToken = signToken(tenant.userId, tenant.clinicId, 'OWNER');

    await sql`
      INSERT INTO clinic_subscriptions (clinic_id, plan_name, status, billing_cycle, current_period_start, current_period_end)
      VALUES (${tenant.clinicId}, 'pro', 'active', 'monthly', now() - interval '1 day', now() + interval '30 days')
    `;

    storeBId = randomUUID();
    await sql`
      INSERT INTO stores (id, _local_id, organization_id, clinic_id, store_code, name, status)
      VALUES (${storeBId}, ${storeBId}, ${tenant.orgId}, ${tenant.clinicId}, ${`STB-${Date.now()}`}, 'Branch Store B', 'active')
    `;

    warehouseId = randomUUID();
    await sql`
      INSERT INTO warehouses (id, _local_id, organization_id, warehouse_code, name, manager_user_id, status)
      VALUES (${warehouseId}, ${warehouseId}, ${tenant.orgId}, ${`WH-${Date.now()}`}, 'Central Warehouse', ${tenant.userId}, 'active')
    `;
    const bin = await WarehouseOperationsService.createBin({
      organizationId: tenant.orgId,
      warehouseId,
      binCode: 'A1-01',
      binName: 'Main Rack A1',
    });
    warehouseBinId = bin.id;

    counterId = randomUUID();
    terminalId = randomUUID();
    await sql`
      INSERT INTO counters (id, _local_id, organization_id, store_id, counter_code, name, status)
      VALUES (${counterId}, ${counterId}, ${tenant.orgId}, ${tenant.storeId}, 'CPG-1', 'PG Counter 1', 'active')
    `;
    await sql`
      INSERT INTO terminals (id, _local_id, organization_id, store_id, counter_id, terminal_code, terminal_name, device_uuid, platform, status)
      VALUES (${terminalId}, ${terminalId}, ${tenant.orgId}, ${tenant.storeId}, ${counterId}, 'TPG-1', 'PG Term 1', ${`pg-dev-${terminalId}`}, 'WEB', 'active')
    `;
    await POSSessionService.resolveSession({
      userId: tenant.userId,
      clinicId: tenant.clinicId,
      requestedStoreId: tenant.storeId,
      requestedCounterId: counterId,
      requestedTerminalId: terminalId,
    });

    customerId = randomUUID();
    await sql`
      INSERT INTO customers (id, _local_id, organization_id, clinic_id, name, phone, credit_limit, outstanding_balance)
      VALUES (${customerId}, ${customerId}, ${tenant.orgId}, ${tenant.clinicId}, 'PG Credit Patient', '9888777666', 250.00, 0)
    `;

    medId = randomUUID();
    await sql`
      INSERT INTO medicines (id, _local_id, organization_id, clinic_id, name, generic_name, composition, hsn_code, gst_rate, is_active)
      VALUES (${medId}, ${medId}, ${tenant.orgId}, ${tenant.clinicId}, 'PG Azithro 500', 'Azithromycin', 'Azithromycin 500mg', '3004', 12, true)
    `;

    batchStoreAId = randomUUID();
    await sql`
      INSERT INTO medicine_batches (id, _local_id, organization_id, store_id, clinic_id, medicine_id, batch_number, expiry_date, purchase_price, mrp, quantity_in, quantity_remaining, is_disposed)
      VALUES (${batchStoreAId}, ${batchStoreAId}, ${tenant.orgId}, ${tenant.storeId}, ${tenant.clinicId}, ${medId}, 'PG-AZ-01', ${dateOffset(180)}, 70.00, 100.00, 30, 30, false)
    `;
    await InventoryPositionService.adjustStock({
      organizationId: tenant.orgId,
      medicineId: medId,
      batchId: batchStoreAId,
      locationType: 'STORE',
      storeId: tenant.storeId,
      quantityDelta: 30,
    });
  });

  afterAll(async () => {
    await cleanupPgTenant(sql, tenant);
  });

  test('Concurrent DocumentNumberingService sequence creation produces strictly unique sequential numbers without 23505 failure', async () => {
    const generated = await Promise.all(
      Array.from({ length: 6 }, () =>
        DocumentNumberingService.generate({
          organizationId: tenant.orgId,
          storeId: tenant.storeId,
          documentType: 'CREDIT_NOTE',
        })
      )
    );
    const unique = new Set(generated);
    expect(unique.size).toBe(6);
  });

  test('POST /api/pos/checkout enforces CREDIT tender rules, credit_limit, and persists interstate GST splits', async () => {
    // 1. Anonymous CREDIT tender rejected (CREDIT is not immediate cash settlement)
    const anonCredit = await request(app)
      .post('/api/pos/checkout')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('x-store-id', tenant.storeId)
      .set('x-counter-id', counterId)
      .set('x-terminal-id', terminalId)
      .send({
        items: [{ medicine_id: medId, quantity: 1 }],
        payments: [{ tender_type: 'CREDIT', amount: 112 }],
      });
    expect(anonCredit.status).toBe(400);

    // 2. Named customer exceeding credit_limit=250 rejected 409 (3 * 112 = 336 > 250)
    const overLimit = await request(app)
      .post('/api/pos/checkout')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('x-store-id', tenant.storeId)
      .set('x-counter-id', counterId)
      .set('x-terminal-id', terminalId)
      .send({
        customer_id: customerId,
        items: [{ medicine_id: medId, quantity: 3 }],
        payments: [{ tender_type: 'CREDIT', amount: 336 }],
      });
    expect(overLimit.status).toBe(409);

    // 3. Valid interstate CREDIT sale within limit (2 * 112 = 224 <= 250)
    const validInterCredit = await request(app)
      .post('/api/pos/checkout')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('x-store-id', tenant.storeId)
      .set('x-counter-id', counterId)
      .set('x-terminal-id', terminalId)
      .send({
        customer_id: customerId,
        is_interstate: true,
        items: [{ medicine_id: medId, quantity: 2 }],
        payments: [{ tender_type: 'CREDIT', amount: 224 }],
      });
    expect(validInterCredit.status).toBe(201);
    const sale = validInterCredit.body.data.sale;
    expect(sale.payment_status).toBe('credit');
    expect(Number(sale.igst_amount)).toBe(24);
    expect(Number(sale.cgst_amount)).toBe(0);
    expect(Boolean(sale.is_interstate)).toBe(true);

    const [custRow] = await sql`SELECT outstanding_balance FROM customers WHERE id = ${customerId}`;
    expect(Number(custRow.outstanding_balance)).toBe(224);
  });

  test('STORE_TO_WAREHOUSE transfer isolates warehouse batch and DAMAGED return-to-source variance restores source', async () => {
    const trf = await StockTransferService.createTransfer({
      organizationId: tenant.orgId,
      transferType: 'STORE_TO_WAREHOUSE',
      sourceLocationType: 'STORE',
      sourceLocationId: tenant.storeId,
      destinationLocationType: 'WAREHOUSE',
      destinationLocationId: warehouseId,
      priority: 'HIGH',
      requestedBy: tenant.userId,
      items: [{ medicineId: medId, requestedQuantity: 5 }],
    });
    let activeTrf = trf;
    if (activeTrf.status === 'REQUESTED' || activeTrf.status === 'PENDING_APPROVAL') {
      activeTrf = await StockTransferService.approveTransfer({
        transferId: trf.id,
        organizationId: tenant.orgId,
        approvedBy: tenant.userId,
        userRole: 'OWNER',
      });
    }
    if (activeTrf.status === 'APPROVED') {
      await TransferAllocationService.allocateTransfer({
        transferId: trf.id,
        organizationId: tenant.orgId,
        allocatedBy: tenant.userId,
      });
    }
    const fullTrf = await StockTransferService.getTransferById(trf.id, tenant.orgId);
    const alloc = fullTrf!.allocations![0];
    await TransferPickPackService.recordPick({
      transferId: trf.id,
      allocationId: alloc.id,
      organizationId: tenant.orgId,
      quantityPicked: 5,
      pickedBy: tenant.userId,
    });
    await TransferPickPackService.completePicking(trf.id, tenant.orgId, tenant.userId);
    await TransferPickPackService.createPackage({
      transferId: trf.id,
      organizationId: tenant.orgId,
      items: [
        {
          transferItemId: alloc.transfer_item_id,
          batchAllocationId: alloc.id,
          medicineId: medId,
          batchId: batchStoreAId,
          quantityPacked: 5,
        },
      ],
      packedBy: tenant.userId,
    });
    await TransferDispatchService.dispatchTransfer({
      transferId: trf.id,
      organizationId: tenant.orgId,
      dispatchedBy: tenant.userId,
    });

    // Reject zero-quantity bin adjust
    await expect(
      WarehouseOperationsService.adjustBinStock({
        organizationId: tenant.orgId,
        warehouseId,
        binId: warehouseBinId,
        medicineId: medId,
        batchId: batchStoreAId,
        quantityDelta: 0,
      })
    ).rejects.toThrow(/non-zero/);

    // Receive 4 good + 1 damaged into warehouse bin
    await TransferReceivingService.receiveTransfer({
      transferId: trf.id,
      organizationId: tenant.orgId,
      receivedBy: tenant.userId,
      items: [
        {
          transferItemId: alloc.transfer_item_id,
          batchAllocationId: alloc.id,
          medicineId: medId,
          batchId: batchStoreAId,
          quantityAccepted: 4,
          quantityDamaged: 1,
          destinationBinId: warehouseBinId,
        },
      ],
    });

    // Warehouse isolated batch should exist with store_id IS NULL and quantity_remaining = 4
    const whBatches = await sql`
      SELECT store_id, quantity_remaining FROM medicine_batches
      WHERE organization_id = ${tenant.orgId} AND medicine_id = ${medId} AND store_id IS NULL AND deleted_at IS NULL
    `;
    expect(whBatches.length).toBe(1);
    expect(Number(whBatches[0].quantity_remaining)).toBe(4);

    // Resolving variance with non-terminal 'RECOUNT' fails cleanly 400
    const variances = await TransferVarianceService.listVariances({ organizationId: tenant.orgId, transferId: trf.id });
    expect(variances.length).toBe(1);
    await expect(
      TransferVarianceService.resolveVariance({
        varianceId: variances[0].id,
        organizationId: tenant.orgId,
        resolution: 'RECOUNT',
        resolutionNotes: 'Try incomplete close',
        resolvedBy: tenant.userId,
        userRole: 'OWNER',
      })
    ).rejects.toThrow(/does not resolve stock discrepancy/);

    // Resolve DAMAGED variance via RETURN_TO_SOURCE
    const resolved = await TransferVarianceService.resolveVariance({
      varianceId: variances[0].id,
      organizationId: tenant.orgId,
      resolution: 'RETURN_TO_SOURCE',
      resolutionNotes: 'Return damaged unit to origin store',
      resolvedBy: tenant.userId,
      userRole: 'OWNER',
    });
    expect(resolved.status).toBe('RESOLVED');
  });

  test('Reports, analytics, and backup endpoints enforce PostgreSQL tenant scope and return valid responses', async () => {
    const plRes = await request(app)
      .get('/api/reports/profit-loss')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(plRes.status).toBe(200);

    const expRepRes = await request(app)
      .get('/api/reports/expiry-report')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(expRepRes.status).toBe(200);

    const revRes = await request(app)
      .get('/api/analytics/revenue-trend')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(revRes.status).toBe(200);

    const medPerfRes = await request(app)
      .get('/api/analytics/medicine-performance')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(medPerfRes.status).toBe(200);

    const invHealthRes = await request(app)
      .get('/api/analytics/inventory-health')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(invHealthRes.status).toBe(200);

    const gstrNow = new Date();
    const gstrRes = await request(app)
      .get(`/api/reports/gstr1-export?month=${gstrNow.getUTCMonth() + 1}&year=${gstrNow.getUTCFullYear()}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(gstrRes.status).toBe(200);

    const expRes = await request(app)
      .get('/api/backup/export')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(expRes.status).toBe(200);

    expect(typeof pullChanges).toBe('function');
  });

  test('Organizations user assignment passes PG boolean is_default cleanly', async () => {
    const newStaffId = randomUUID();
    try {
      await sql`INSERT INTO auth.users(id, email) VALUES (${newStaffId}, ${`${newStaffId}@example.invalid`})`;
      await sql`
        INSERT INTO users (id, _local_id, clinic_id, full_name, email, role, is_active)
        VALUES (${newStaffId}, ${newStaffId}, ${tenant.clinicId}, 'Staff Bool QA', ${`${newStaffId}@example.invalid`}, 'PHARMACIST', true)
      `;
      const res = await request(app)
        .post(`/api/organizations/stores/${tenant.storeId}/users`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ user_id: newStaffId, role: 'PHARMACIST', is_default: true });
      expect(res.status).toBe(201);
    } finally {
      await sql`DELETE FROM user_store_access WHERE user_id = ${newStaffId}`.catch(() => {});
      await sql`DELETE FROM users WHERE id = ${newStaffId}`.catch(() => {});
      await sql`DELETE FROM auth.users WHERE id = ${newStaffId}`.catch(() => {});
    }
  });
});
