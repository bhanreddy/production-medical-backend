import './initQaEnv';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import sql from '../../src/db';
import { createApp } from '../../src/app';
import { seedPgTenant, cleanupPgTenant, type TenantSeed } from './integrationEnv';
import { SupervisorAuthService } from '../../src/services/supervisorAuth';
import { PrescriptionService } from '../../src/services/prescription/prescriptionService';
import { DispensingEngine } from '../../src/services/prescription/dispensingEngine';
import { PatientAllergyService, DefaultDrugKnowledgeProvider } from '../../src/services/prescription/pharmacySafetyEngine';
import { LoyaltyEngine } from '../../src/services/commercial/loyaltyEngine';
import { OrderLifecycleService } from '../../src/services/oms/orderLifecycleService';
import { OrderPickPackService } from '../../src/services/oms/orderPickPackService';
import { OrderToSaleConverter } from '../../src/services/oms/orderToSaleConverter';

const app = createApp();
const JWT_SECRET = process.env.JWT_SECRET || 'test_secret_for_jwt_testing_1234567890';

function signToken(userId: string, clinicId: string, role: string): string {
  return jwt.sign({ sub: userId, clinic_id: clinicId, role, plan: 'pro', token_use: 'access' }, JWT_SECRET, {
    expiresIn: '1h',
  });
}

describe('PostgreSQL POS Checkout, FEFO, Commercial, Supervisor PIN, Rx Safety, Returns & OMS Integration Suite', () => {
  let tenant: TenantSeed;
  let cashierId: string;
  let ownerToken: string;
  let cashierToken: string;

  let otcMedId: string;
  let dupIngredientMedId: string;
  let batchExpiredId: string;
  let batchDisposedId: string;
  let batchEarlyId: string;
  let batchLateId: string;
  let dupBatchId: string;
  let customerId: string;
  let couponCode: string;

  const dateOffset = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

  beforeAll(async () => {
    tenant = await seedPgTenant(sql, { role: 'OWNER', name: 'POS Enterprise QA' });
    ownerToken = signToken(tenant.userId, tenant.clinicId, 'OWNER');

    await sql`
      INSERT INTO clinic_subscriptions (clinic_id, plan_name, status, billing_cycle, current_period_start, current_period_end)
      VALUES (${tenant.clinicId}, 'pro', 'active', 'monthly', now() - interval '1 day', now() + interval '30 days')
    `;

    cashierId = randomUUID();
    await sql`INSERT INTO auth.users(id, email) VALUES (${cashierId}, ${`${cashierId}@example.invalid`})`;
    await sql`
      INSERT INTO users (id, _local_id, clinic_id, full_name, email, role, is_active)
      VALUES (${cashierId}, ${cashierId}, ${tenant.clinicId}, 'QA Cashier', ${`${cashierId}@example.invalid`}, 'CASHIER', true)
    `;
    await sql`
      INSERT INTO user_organization_access (id, _local_id, user_id, organization_id, role, is_active)
      VALUES (${randomUUID()}, ${`${cashierId}:${tenant.orgId}`}, ${cashierId}, ${tenant.orgId}, 'CASHIER', true)
    `;
    await sql`
      INSERT INTO user_store_access (id, _local_id, user_id, organization_id, store_id, role, is_default, is_active)
      VALUES (${randomUUID()}, ${`${cashierId}:${tenant.storeId}`}, ${cashierId}, ${tenant.orgId}, ${tenant.storeId}, 'CASHIER', true, true)
    `;
    cashierToken = signToken(cashierId, tenant.clinicId, 'CASHIER');

    // Configure manager scrypt supervisor PIN
    await SupervisorAuthService.setSupervisorPin({
      organizationId: tenant.orgId,
      targetUserId: tenant.userId,
      actingUserId: tenant.userId,
      actingUserRole: 'OWNER',
      newPin: '4829',
    });

    // Seed Customer & Loyalty account
    customerId = randomUUID();
    await sql`
      INSERT INTO customers (id, _local_id, organization_id, store_id, clinic_id, name, phone, outstanding_balance)
      VALUES (${customerId}, ${customerId}, ${tenant.orgId}, ${tenant.storeId}, ${tenant.clinicId}, 'POS Loyalist QA', '9876500001', 0)
    `;
    await LoyaltyEngine.getOrCreateProgram(tenant.orgId);
    await LoyaltyEngine.recordTransaction({
      organizationId: tenant.orgId,
      customerId,
      transactionType: 'EARN',
      credits: 100,
      monetaryValuePaise: 2500,
      idempotencyKey: `seed-loy-${customerId}`,
      notes: 'Seed credits for PG QA',
    });

    // Seed Active Coupon
    couponCode = `QA10_${tenant.orgId.slice(0, 6).toUpperCase()}`;
    await sql`
      INSERT INTO coupons (id, _local_id, organization_id, code, coupon_type, discount_type, discount_value, min_spend_paise, max_uses_per_customer, status, is_active)
      VALUES (${randomUUID()}, ${randomUUID()}, ${tenant.orgId}, ${couponCode}, 'PUBLIC', 'PERCENTAGE', 10, 10000, 5, 'ACTIVE', true)
    `;

    // Seed OTC Medicine + Multi-Batch FEFO Setup (including Expired & Disposed batches)
    otcMedId = randomUUID();
    dupIngredientMedId = randomUUID();
    await sql`
      INSERT INTO medicines (id, _local_id, organization_id, clinic_id, name, generic_name, composition, gst_rate, prescription_required, is_active)
      VALUES
        (${otcMedId}, ${otcMedId}, ${tenant.orgId}, ${tenant.clinicId}, 'Crocin 650 QA', 'Paracetamol', 'Paracetamol 650mg', 12, false, true),
        (${dupIngredientMedId}, ${dupIngredientMedId}, ${tenant.orgId}, ${tenant.clinicId}, 'Dolo 500 QA', 'Paracetamol', 'Paracetamol 500mg', 12, false, true)
    `;

    batchExpiredId = randomUUID();
    batchDisposedId = randomUUID();
    batchEarlyId = randomUUID();
    batchLateId = randomUUID();
    dupBatchId = randomUUID();

    await sql`
      INSERT INTO medicine_batches (id, _local_id, organization_id, store_id, clinic_id, medicine_id, batch_number, expiry_date, quantity_in, quantity_remaining, purchase_price, mrp, is_disposed)
      VALUES
        (${batchExpiredId}, ${batchExpiredId}, ${tenant.orgId}, ${tenant.storeId}, ${tenant.clinicId}, ${otcMedId}, 'B-EXP', ${dateOffset(-10)}, 50, 50, 50, 100, false),
        (${batchDisposedId}, ${batchDisposedId}, ${tenant.orgId}, ${tenant.storeId}, ${tenant.clinicId}, ${otcMedId}, 'B-DISP', ${dateOffset(20)}, 50, 50, 50, 100, true),
        (${batchEarlyId}, ${batchEarlyId}, ${tenant.orgId}, ${tenant.storeId}, ${tenant.clinicId}, ${otcMedId}, 'B-FEFO-1', ${dateOffset(60)}, 3, 3, 60, 100, false),
        (${batchLateId}, ${batchLateId}, ${tenant.orgId}, ${tenant.storeId}, ${tenant.clinicId}, ${otcMedId}, 'B-FEFO-2', ${dateOffset(360)}, 20, 20, 60, 100, false),
        (${dupBatchId}, ${dupBatchId}, ${tenant.orgId}, ${tenant.storeId}, ${tenant.clinicId}, ${dupIngredientMedId}, 'B-DUP-1', ${dateOffset(240)}, 20, 20, 40, 80, false)
    `;

    for (const [bId, mId, qty] of [
      [batchEarlyId, otcMedId, 3],
      [batchLateId, otcMedId, 20],
      [dupBatchId, dupIngredientMedId, 20],
    ] as const) {
      await sql`
        INSERT INTO inventory_positions (id, _local_id, organization_id, medicine_id, batch_id, location_type, store_id, quantity_on_hand, quantity_reserved, quantity_available)
        VALUES (${randomUUID()}, ${randomUUID()}, ${tenant.orgId}, ${mId}, ${bId}, 'STORE', ${tenant.storeId}, ${qty}, 0, ${qty})
      `;
    }
  });

  afterAll(async () => {
    try {
      await cleanupPgTenant(sql, tenant);
      await sql`DELETE FROM users WHERE id = ${cashierId}`.catch(() => {});
      await sql`DELETE FROM auth.users WHERE id = ${cashierId}`.catch(() => {});
    } finally {
      await sql.end();
    }
  });

  it('executes POS v2 checkout with FEFO multi-batch deduction, GST, coupon, loyalty, idempotency, returns & dashboard reconciliation', async () => {
    const idempKey = `pos-fefo-${randomUUID()}`;
    const checkoutBody = {
      customer_id: customerId,
      coupon_code: couponCode,
      redeem_loyalty_credits: 50,
      idempotency_key: idempKey,
      items: [{ medicine_id: otcMedId, quantity: 5 }],
      payments: [{ tender_type: 'UPI', amount: 1000 }],
    };

    const res = await request(app)
      .post('/api/pos/checkout')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send(checkoutBody);

    expect(res.status).toBe(201);
    const { sale, items: saleItems } = res.body.data;
    expect(sale.id).toBeDefined();
    expect(saleItems).toHaveLength(1);
    expect(Number(sale.gst_amount)).toBeGreaterThan(0);
    expect(Number(sale.discount)).toBeGreaterThan(0);

    // FEFO skipped expired & disposed batches, depleted B-FEFO-1 (3 -> 0) and deducted 2 from B-FEFO-2 (20 -> 18)
    const batches = await sql`
      SELECT id, quantity_remaining FROM medicine_batches
      WHERE id IN (${batchExpiredId}, ${batchDisposedId}, ${batchEarlyId}, ${batchLateId})
    `;
    const qtyById = new Map(batches.map((b: any) => [b.id, Number(b.quantity_remaining)]));
    expect(qtyById.get(batchExpiredId)).toBe(50);
    expect(qtyById.get(batchDisposedId)).toBe(50);
    expect(qtyById.get(batchEarlyId)).toBe(0);
    expect(qtyById.get(batchLateId)).toBe(18);

    // Multi-batch allocation & commercial snapshot rows written cleanly
    const allocs = await sql`SELECT batch_id, allocated_quantity FROM sale_batch_allocations WHERE sale_id = ${sale.id}`;
    expect(allocs).toHaveLength(2);
    const snaps = await sql`SELECT id FROM sale_commercial_snapshots WHERE sale_id = ${sale.id}`;
    expect(snaps).toHaveLength(1);

    // Replay with same idempotency key must NOT deduct B-FEFO-2 again
    const replay = await request(app)
      .post('/api/pos/checkout')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send(checkoutBody);
    expect(replay.status).toBe(200);
    expect(replay.body.data.is_idempotent_replay).toBe(true);
    const [bLateAfterReplay] = await sql`SELECT quantity_remaining FROM medicine_batches WHERE id = ${batchLateId}`;
    expect(Number(bLateAfterReplay.quantity_remaining)).toBe(18);

    // Partial POS Return restores stock & updates dashboard net revenue
    const saleItemId = saleItems[0].id;
    const retRes = await request(app)
      .post('/api/pos/returns')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        original_sale_id: sale.id,
        refund_method: 'CASH',
        items: [{ sale_item_id: saleItemId, quantity: 2, reason_code: 'CUSTOMER_RETURN' }],
      });
    expect(retRes.status).toBe(201);

    // Attempting over-return cumulatively (already returned 2 of 5 -> cannot return 4 more) fails cleanly
    const overRet = await request(app)
      .post('/api/pos/returns')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        original_sale_id: sale.id,
        refund_method: 'CASH',
        items: [{ sale_item_id: saleItemId, quantity: 4, reason_code: 'CUSTOMER_RETURN' }],
      });
    expect([400, 409]).toContain(overRet.status);

    // Financial dashboard nets returns out cleanly
    const dashRes = await request(app).get('/api/reports/dashboard').set('Authorization', `Bearer ${ownerToken}`);
    expect(dashRes.status).toBe(200);
    const totalRevenue = dashRes.body.data.daily_chart.reduce((acc: number, d: any) => acc + Number(d.revenue || 0), 0);
    expect(totalRevenue).toBeGreaterThan(0);
    expect(Number(dashRes.body.data.week_revenue)).toBe(totalRevenue);
    expect(totalRevenue).toBeLessThan(Number(sale.net_amount));
  });

  it('enforces scrypt supervisor PIN verification and single-use checkout consumption', async () => {
    // High discount (25%) blocked without supervisor_auth_id
    const blockedRes = await request(app)
      .post('/api/pos/checkout')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        items: [{ medicine_id: otcMedId, quantity: 1, discount_pct: 25 }],
        payments: [{ tender_type: 'CASH', amount: 100 }],
      });
    expect(blockedRes.status).toBe(403);
    expect(blockedRes.body.error.code).toBe('SUPERVISOR_APPROVAL_REQUIRED');

    // Wrong PIN rejected
    const badPinRes = await request(app)
      .post('/api/pos/authorize')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        action_type: 'HIGH_DISCOUNT',
        supervisor_pin: '0000',
        supervisor_user_id: tenant.userId,
        reason: 'Customer discount test',
      });
    expect([401, 403]).toContain(badPinRes.status);

    // Valid PIN issues scoped single-use authorization
    const authRes = await request(app)
      .post('/api/pos/authorize')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        action_type: 'HIGH_DISCOUNT',
        supervisor_pin: '4829',
        supervisor_user_id: tenant.userId,
        reason: 'Approved 25% discount',
      });
    expect([200, 201]).toContain(authRes.status);
    const authId = authRes.body.data.authorization_id || authRes.body.data.authorizationId;
    expect(authId).toBeDefined();

    // First checkout consumes the authorization
    const okRes = await request(app)
      .post('/api/pos/checkout')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        supervisor_auth_id: authId,
        items: [{ medicine_id: otcMedId, quantity: 1, discount_pct: 25 }],
        payments: [{ tender_type: 'CASH', amount: 100 }],
      });
    expect(okRes.status).toBe(201);

    // Replaying consumed authorization fails
    const replayAuth = await request(app)
      .post('/api/pos/checkout')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        supervisor_auth_id: authId,
        items: [{ medicine_id: otcMedId, quantity: 1, discount_pct: 25 }],
        payments: [{ tender_type: 'CASH', amount: 100 }],
      });
    expect([403, 409]).toContain(replayAuth.status);
  });

  it('enforces prescription validity/dispense limits and allergy/duplicate ingredient clinical safety in PG', async () => {
    // 1. Expired Rx blocked on verification & dispensing
    const expiredRx = await PrescriptionService.createPrescription({
      organizationId: tenant.orgId,
      storeId: tenant.storeId,
      patientId: customerId,
      doctorName: 'Dr. Anand',
      doctorRegistrationNumber: 'KA-MED-101',
      validFrom: new Date(Date.now() - 40 * 86_400_000).toISOString(),
      validUntil: new Date(Date.now() - 2 * 86_400_000).toISOString(),
      documentUrl: 'https://storage.invalid/rx-exp.pdf',
      items: [{ raw_text: 'Crocin 650', prescribed_name: 'Crocin 650 QA', matched_product_id: otcMedId, prescribed_quantity: 2 }],
    });
    await expect(
      PrescriptionService.verifyPrescription({
        prescriptionId: expiredRx.prescription.id!,
        organizationId: tenant.orgId,
        verifiedBy: tenant.userId,
      }),
    ).rejects.toMatchObject({ status: 409 });

    // 2. Valid verified Rx with prescribed_quantity = 2 blocks quantity 3
    const validRx = await PrescriptionService.createPrescription({
      organizationId: tenant.orgId,
      storeId: tenant.storeId,
      patientId: customerId,
      doctorName: 'Dr. Meera',
      doctorRegistrationNumber: 'KA-MED-202',
      validUntil: new Date(Date.now() + 14 * 86_400_000).toISOString(),
      documentUrl: 'https://storage.invalid/rx-ok.pdf',
      items: [{ raw_text: 'Crocin 650 x2', prescribed_name: 'Crocin 650 QA', matched_product_id: otcMedId, prescribed_quantity: 2 }],
    });
    const verified = await PrescriptionService.verifyPrescription({
      prescriptionId: validRx.prescription.id!,
      organizationId: tenant.orgId,
      verifiedBy: tenant.userId,
    });
    const rxItemId = verified.items![0].id!;

    const overQty = await DispensingEngine.validateDispensing({
      prescriptionId: verified.id!,
      prescriptionItemId: rxItemId,
      requestedQuantity: 3,
      organizationId: tenant.orgId,
    });
    expect(overQty.allowed).toBe(false);

    const exactQty = await DispensingEngine.validateDispensing({
      prescriptionId: verified.id!,
      prescriptionItemId: rxItemId,
      requestedQuantity: 2,
      organizationId: tenant.orgId,
    });
    expect(exactQty.allowed).toBe(true);

    // 3. Clinical safety warnings: patient allergy + duplicate Paracetamol + honest DISABLED provider status
    await PatientAllergyService.recordAllergy({
      organizationId: tenant.orgId,
      patientId: customerId,
      allergen: 'Paracetamol',
      severity: 'SEVERE',
      recordedBy: tenant.userId,
    });

    const safety = await new DefaultDrugKnowledgeProvider().evaluateClinicalSafety({
      organizationId: tenant.orgId,
      patientId: customerId,
      cartItems: [
        { medicineId: otcMedId, medicineName: 'Crocin 650 QA', composition: 'Paracetamol 650mg' },
        { medicineId: dupIngredientMedId, medicineName: 'Dolo 500 QA', composition: 'Paracetamol 500mg' },
      ],
    });
    expect(safety.providerStatus).toBe('DISABLED_NO_KNOWLEDGE_PROVIDER');
    expect(safety.drugInteractions).toEqual([]);
    expect(safety.allergyWarnings.length).toBeGreaterThanOrEqual(1);
    expect(safety.duplicateIngredientWarning.hasDuplicate).toBe(true);
    expect(safety.duplicateIngredientWarning.duplicateIngredient).toBe('PARACETAMOL');
  });

  it('converts OMS orders to canonical sales while consuming reservations and recording credit outstanding balance', async () => {
    const orderCreated = await OrderLifecycleService.confirmOrder({
      organizationId: tenant.orgId,
      customerId,
      source: 'MANUAL',
      channel: 'RETAIL',
      fulfilmentType: 'STORE_PICKUP',
      requestedStoreId: tenant.storeId,
      items: [{ medicine_id: dupIngredientMedId, quantity: 2 }],
      createdBy: tenant.userId,
    });

    await OrderPickPackService.startPicking({
      orderId: orderCreated.orderId,
      organizationId: tenant.orgId,
      pickerUserId: tenant.userId,
    });
    await OrderPickPackService.pickItem({
      orderId: orderCreated.orderId,
      orderItemId: orderCreated.items[0].id,
      organizationId: tenant.orgId,
      scannedBarcode: 'B-DUP-1',
      pickedQuantity: 2,
      pickedBatchId: dupBatchId,
      pickerUserId: tenant.userId,
    });

    const converted = await OrderToSaleConverter.convertToSale({
      orderId: orderCreated.orderId,
      organizationId: tenant.orgId,
      storeId: tenant.storeId,
      servedByUserId: tenant.userId,
      payments: [{ tender_type: 'CREDIT', amount: Number(orderCreated.order.grand_total) }],
    });

    expect(converted.saleId).toBeDefined();
    expect(converted.invoiceNumber).toBeDefined();

    const [custAfter] = await sql`SELECT outstanding_balance FROM customers WHERE id = ${customerId}`;
    expect(Number(custAfter.outstanding_balance)).toBeCloseTo(Number(orderCreated.order.grand_total), 2);

    const [batchAfter] = await sql`SELECT quantity_remaining FROM medicine_batches WHERE id = ${dupBatchId}`;
    expect(Number(batchAfter.quantity_remaining)).toBe(18);
  });
});
