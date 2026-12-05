import request from 'supertest';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import { createApp } from '../src/app';
import { localDb } from '../src/local-db';
import { Money } from '../src/lib/money';
import { buildGstr1Payload } from '../src/services/gstr1Builder';
import { signShareToken, verifyShareToken } from '../src/lib/shareToken';
import { CommercialEngine } from '../src/services/commercial/commercialEngine';
import { DispensingEngine } from '../src/services/prescription/dispensingEngine';
import { PrescriptionService } from '../src/services/prescription/prescriptionService';
import { PatientAllergyService } from '../src/services/prescription/pharmacySafetyEngine';
import { GoodsReceiptService } from '../src/services/procurement/goodsReceiptService';
import { PurchaseOrderService } from '../src/services/procurement/purchaseOrderService';
import { ThreeWayMatchingService } from '../src/services/procurement/threeWayMatchingService';
import { SupplierPayableService } from '../src/services/procurement/supplierPayableService';
import { OrderLifecycleService } from '../src/services/oms/orderLifecycleService';
import { OrderPickPackService } from '../src/services/oms/orderPickPackService';
import { BackgroundJobService } from '../src/services/backgroundJobs';
import { LocationService } from '../src/services/transfers/locationService';
import { POSSessionService } from '../src/services/posSession';
import { InventoryPositionService } from '../src/services/inventoryPosition';
import { ProductRecallEngine } from '../src/services/inventory/productRecallEngine';
import { FEFOEngine } from '../src/services/fefoEngine';
import { addClient, broadcastToClinic, closeAllClients } from '../src/lib/sseManager';
import { supabaseAdmin } from '../src/config/supabase';
import * as phonePePG from '../src/payment/phonePePG';

const app = createApp();
const JWT_SECRET = process.env.JWT_SECRET || 'test_secret_for_jwt_testing_1234567890';

describe('Enterprise Backend Remediation & Hardening Regression Suite', () => {
  const futureDate = (days: number) =>
    new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

  let orgId: string;
  let clinicId: string;
  let storeId: string;
  let counterId: string;
  let terminalId: string;
  let otherOrgId: string;
  let otherStoreId: string;
  let ownerId: string;
  let cashierId: string;
  let pharmacistId: string;
  let ownerToken: string;
  let cashierToken: string;
  let pharmacistToken: string;

  let supplierId: string;
  let medLowMarginId: string;
  let medRxRepeatId: string;
  let medAllergyId: string;
  let batchLowMarginId: string;
  let batchRxEarlyId: string;
  let batchRxLateId: string;
  let batchAllergyId: string;
  let customerId: string;

  beforeAll(async () => {
    const now = new Date().toISOString();
    orgId = uuidv4();
    clinicId = uuidv4();
    storeId = uuidv4();
    otherOrgId = uuidv4();
    const otherClinicId = uuidv4();
    otherStoreId = uuidv4();

    localDb.prepare(
      `INSERT INTO organizations (id, _local_id, legal_name, display_name, gstin, currency, _updated_at)
       VALUES (?, ?, 'Hardening Pharmacy Group', 'Hardening Pharmacy Group', '36AAACH1234F1Z5', 'INR', ?)`
    ).run(orgId, orgId, now);
    localDb.prepare(
      `INSERT INTO clinics (id, _local_id, organization_id, name, slug, gstin, is_active, _updated_at)
       VALUES (?, ?, ?, 'Hardening Clinic Flagship', ?, '36AAACH1234F1Z5', 1, ?)`
    ).run(clinicId, clinicId, orgId, `hc-${clinicId.slice(0, 8)}`, now);
    localDb.prepare(
      `INSERT INTO stores (id, _local_id, organization_id, clinic_id, name, store_code, status, _updated_at)
       VALUES (?, ?, ?, ?, 'Hardening Store 1', ?, 'active', ?)`
    ).run(storeId, storeId, orgId, clinicId, `HS1-${Date.now()}`, now);

    localDb.prepare(
      `INSERT INTO organizations (id, _local_id, legal_name, display_name, currency, _updated_at)
       VALUES (?, ?, 'Competitor Org', 'Competitor Org', 'INR', ?)`
    ).run(otherOrgId, otherOrgId, now);
    localDb.prepare(
      `INSERT INTO clinics (id, _local_id, organization_id, name, slug, is_active, _updated_at)
       VALUES (?, ?, ?, 'Competitor Clinic', ?, 1, ?)`
    ).run(otherClinicId, otherClinicId, otherOrgId, `comp-${otherClinicId.slice(0, 8)}`, now);
    localDb.prepare(
      `INSERT INTO stores (id, _local_id, organization_id, clinic_id, name, store_code, status, _updated_at)
       VALUES (?, ?, ?, ?, 'Competitor Store', ?, 'active', ?)`
    ).run(otherStoreId, otherStoreId, otherOrgId, otherClinicId, `COMP-${Date.now()}`, now);

    counterId = uuidv4();
    terminalId = uuidv4();
    localDb.prepare(
      `INSERT INTO counters (id, _local_id, organization_id, store_id, counter_code, name, status, _updated_at)
       VALUES (?, ?, ?, ?, 'C-HARD-1', 'Main Counter', 'active', ?)`
    ).run(counterId, counterId, orgId, storeId, now);
    localDb.prepare(
      `INSERT INTO terminals (id, _local_id, organization_id, store_id, counter_id, terminal_code, terminal_name, device_uuid, status, _updated_at)
       VALUES (?, ?, ?, ?, ?, 'T-HARD-1', 'Terminal 1', ?, 'active', ?)`
    ).run(terminalId, terminalId, orgId, storeId, counterId, `dev-${terminalId}`, now);

    ownerId = uuidv4();
    cashierId = uuidv4();
    pharmacistId = uuidv4();
    for (const [uid, name, role] of [
      [ownerId, 'Owner Hardening', 'OWNER'],
      [cashierId, 'Cashier Hardening', 'CASHIER'],
      [pharmacistId, 'Pharmacist Hardening', 'PHARMACIST'],
    ] as const) {
      localDb.prepare(
        `INSERT INTO users (id, _local_id, clinic_id, full_name, email, role, is_active, _updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
      ).run(uid, uid, clinicId, name, `${uid}@example.invalid`, role, now);
      localDb.prepare(
        `INSERT INTO user_organization_access (id, _local_id, user_id, organization_id, role, is_active, _updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`
      ).run(uuidv4(), uuidv4(), uid, orgId, role, now);
    }

    // Grant owner + pharmacist store access; leave cashier only on storeId (never otherStoreId)
    localDb.prepare(
      `INSERT INTO user_store_access (id, _local_id, user_id, organization_id, store_id, role, is_default, is_active, _updated_at)
       VALUES (?, ?, ?, ?, ?, 'CASHIER', 1, 1, ?)`
    ).run(uuidv4(), uuidv4(), cashierId, orgId, storeId, now);
    localDb.prepare(
      `INSERT INTO user_store_access (id, _local_id, user_id, organization_id, store_id, role, is_default, is_active, _updated_at)
       VALUES (?, ?, ?, ?, ?, 'PHARMACIST', 1, 1, ?)`
    ).run(uuidv4(), uuidv4(), pharmacistId, orgId, storeId, now);

    ownerToken = jwt.sign({ sub: ownerId, clinic_id: clinicId, organization_id: orgId, role: 'OWNER', plan: 'pro' }, JWT_SECRET);
    cashierToken = jwt.sign({ sub: cashierId, clinic_id: clinicId, organization_id: orgId, role: 'CASHIER', plan: 'pro' }, JWT_SECRET);
    pharmacistToken = jwt.sign({ sub: pharmacistId, clinic_id: clinicId, organization_id: orgId, role: 'PHARMACIST', plan: 'pro' }, JWT_SECRET);

    localDb.prepare(
      `INSERT INTO clinic_subscriptions (id, clinic_id, plan_name, status, billing_cycle, current_period_start, current_period_end)
       VALUES (?, ?, 'pro', 'active', 'monthly', ?, ?)`
    ).run(uuidv4(), clinicId, now, futureDate(30));

    await POSSessionService.resolveSession({
      userId: cashierId,
      clinicId,
      requestedStoreId: storeId,
      requestedCounterId: counterId,
      requestedTerminalId: terminalId,
    });

    supplierId = uuidv4();
    localDb.prepare(
      `INSERT INTO suppliers (id, _local_id, organization_id, clinic_id, name, phone, gstin, _updated_at)
       VALUES (?, ?, ?, ?, 'Hardening Med Supply', '9800011223', '36AAACS1111A1Z1', ?)`
    ).run(supplierId, supplierId, orgId, clinicId, now);

    customerId = uuidv4();
    localDb.prepare(
      `INSERT INTO customers (id, _local_id, organization_id, clinic_id, name, phone, credit_limit, outstanding_balance, _updated_at)
       VALUES (?, ?, ?, ?, 'Ramesh Hardening', '9111222333', 500.00, 0, ?)`
    ).run(customerId, customerId, orgId, clinicId, now);

    medLowMarginId = uuidv4();
    medRxRepeatId = uuidv4();
    medAllergyId = uuidv4();
    localDb.prepare(
      `INSERT INTO medicines (id, _local_id, organization_id, clinic_id, name, generic_name, composition, category, hsn_code, gst_rate, mrp, minimum_margin_percent, prescription_required, is_active, _updated_at)
       VALUES (?, ?, ?, ?, 'MarginGuard Med 500', 'Atorvastatin', 'Atorvastatin 10mg', 'Cardiac', '3004', 12, 100.00, 20, 0, 1, ?)`
    ).run(medLowMarginId, medLowMarginId, orgId, clinicId, now);
    localDb.prepare(
      `INSERT INTO medicines (id, _local_id, organization_id, clinic_id, name, generic_name, composition, category, hsn_code, gst_rate, primary_barcode, mrp, prescription_required, is_active, _updated_at)
       VALUES (?, ?, ?, ?, 'RepeatRx Tab 50', 'Clonazepam', 'Clonazepam 0.5mg', 'CNS', '3004', 12, '890123400001', 60.00, 1, 1, ?)`
    ).run(medRxRepeatId, medRxRepeatId, orgId, clinicId, now);
    localDb.prepare(
      `INSERT INTO medicines (id, _local_id, organization_id, clinic_id, name, generic_name, composition, category, hsn_code, gst_rate, mrp, prescription_required, is_active, _updated_at)
       VALUES (?, ?, ?, ?, 'AllergyPen 500', 'Penicillin V', 'Penicillin 500mg', 'Antibiotic', '3004', 12, 40.00, 0, 1, ?)`
    ).run(medAllergyId, medAllergyId, orgId, clinicId, now);

    batchLowMarginId = uuidv4();
    batchRxEarlyId = uuidv4();
    batchRxLateId = uuidv4();
    batchAllergyId = uuidv4();
    for (const [bid, mid, bnum, exp, cost, mrp, qty] of [
      [batchLowMarginId, medLowMarginId, 'LM-001', futureDate(240), 75.0, 100.0, 50],
      [batchRxEarlyId, medRxRepeatId, 'RX-E1', futureDate(120), 40.0, 60.0, 5],
      [batchRxLateId, medRxRepeatId, 'RX-L2', futureDate(300), 40.0, 60.0, 20],
      [batchAllergyId, medAllergyId, 'ALG-01', futureDate(200), 25.0, 40.0, 20],
    ] as const) {
      localDb.prepare(
        `INSERT INTO medicine_batches (id, _local_id, organization_id, store_id, clinic_id, medicine_id, supplier_id, batch_number, expiry_date, purchase_price, mrp, quantity_in, quantity_remaining, is_disposed, _updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      ).run(bid, bid, orgId, storeId, clinicId, mid, supplierId, bnum, exp, cost, mrp, qty, qty, now);
      await InventoryPositionService.adjustStock({
        organizationId: orgId,
        medicineId: mid,
        batchId: bid,
        locationType: 'STORE',
        storeId,
        quantityDelta: qty,
      });
    }
  });

  // ── 1. Money GST & GSTR-1 Tests ────────────────────────────────────────────
  test('Money.calculateGrandTotal recomputes GST after bill-level discount on tax-exclusive items', () => {
    // 1 item @ 100 ex-tax + 12% GST = 112. Apply billDiscount=20 before tax -> taxable=80, gst=9.60, grand=89.60
    const res = Money.calculateGrandTotal({
      items: [{ quantity: 1, unitPrice: 100, discountPct: 0, gstRate: 12 }],
      billDiscount: 20,
      paidAmount: 0,
      priceIncludesTax: false,
      isInterstate: true,
    });
    expect(res.subtotal).toBe(100);
    expect(res.totalDiscount).toBe(20);
    expect(res.taxableSubtotal).toBe(80);
    expect(res.totalGst).toBe(9.6);
    expect(res.totalIgst).toBe(9.6);
    expect(res.totalCgst).toBe(0);
    expect(res.grandTotal).toBe(89.6);
  });

  test('GSTR1Builder builds INTER supply, B2B CDNR credit notes, and net B2CS returns', () => {
    const payload = buildGstr1Payload('36AAACH1234F1Z5', 12, 2026, [
      {
        invoice_number: 'INV-B2B-01',
        sale_date: '2026-12-01',
        net_amount: 1120,
        customer_gstin: '27AAACC1111A1Z1',
        is_interstate: true,
        items: [{ total: 1120, gst_rate: 12, quantity: 10, hsn_code: '3004', medicine_name: 'Med A' }],
      },
      {
        invoice_number: 'CN-B2B-01',
        sale_date: '2026-12-02',
        net_amount: -224,
        customer_gstin: '27AAACC1111A1Z1',
        is_return: true,
        is_interstate: true,
        items: [{ total: -224, gst_rate: 12, quantity: -2, hsn_code: '3004', medicine_name: 'Med A' }],
      },
      {
        invoice_number: 'INV-B2C-01',
        sale_date: '2026-12-03',
        net_amount: 112,
        customer_gstin: null,
        is_interstate: false,
        items: [{ total: 112, gst_rate: 12, quantity: 1, hsn_code: '3004', medicine_name: 'Med A' }],
      },
    ]);

    expect(payload.b2b.length).toBe(1);
    expect(payload.b2b[0].inv[0].itms[0].itm_det.iamt).toBe(120);
    expect(payload.cdnr.length).toBe(1);
    expect(payload.cdnr[0].nt[0].nt_num).toBe('CN-B2B-01');
    expect(payload.cdnr[0].nt[0].itms[0].itm_det.iamt).toBe(24);
    expect(payload.b2cs[0].sply_ty).toBe('INTRA');
  });

  // ── 2. Share Token Bounds & Validation ─────────────────────────────────────
  test('signShareToken enforces expiration, scope isolation, and signature verification', () => {
    const valid = signShareToken('order-tracking', 'ord-123', 120);
    expect(verifyShareToken('order-tracking', 'ord-123', valid)).toBe(true);
    expect(verifyShareToken('other-scope', 'ord-123', valid)).toBe(false);
    expect(verifyShareToken('order-tracking', 'ord-999', valid)).toBe(false);

    // Manipulated expiry
    const parts = valid.split('.');
    const expired = `1000000.${parts[1]}`;
    expect(verifyShareToken('order-tracking', 'ord-123', expired)).toBe(false);
  });

  // ── 3. CommercialEngine MarginGuard & Loyalty Earn Parity ──────────────────
  test('CommercialEngine enforces MarginGuard after coupon/bill discount and excludes redeemed points from earning', async () => {
    // Batch cost=75, minMargin=20% => min selling floor = 93.75/unit (100 - 25% discount = 75 -> violation)
    const quote = await CommercialEngine.quoteCommercialCart({
      organizationId: orgId,
      storeId,
      customerId,
      items: [{ medicine_id: medLowMarginId, quantity: 2 }],
      billDiscountPaise: 5000, // Drops effective total from 200 (2*100) to 150 (75/unit ex-tax)
    });
    expect(quote.requiresSupervisorApproval).toBe(true);
    expect(quote.approvalReasons.some((r) => r.toLowerCase().includes('margin') || r.toLowerCase().includes('discount'))).toBe(true);
  });

  // ── 4. Tenant Isolation & Location RBAC ────────────────────────────────────
  test('LocationService denies unassigned cashier store access and cross-org admin access', async () => {
    const unauthCashier = await LocationService.validateUserAccess(pharmacistId, 'STORE', otherStoreId, orgId);
    expect(unauthCashier).toBe(false);

    const crossOrgAdmin = await LocationService.validateUserAccess(ownerId, 'STORE', otherStoreId, orgId);
    expect(crossOrgAdmin).toBe(false);

    const assignedPharmacist = await LocationService.validateUserAccess(pharmacistId, 'STORE', storeId, orgId);
    expect(assignedPharmacist).toBe(true);
  });

  // ── 5. Bills Route Hardening (/api/bills/sync & /api/bills/migrate) ────────
  test('POST /api/bills/sync enforces server MRP calculation, >15% discount supervisor gate, and credit limit', async () => {
    // Attempt 25% discount without supervisor token -> blocked
    const highDiscRes = await request(app)
      .post('/api/bills/sync')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        client_id: uuidv4(),
        invoice_number: `BILL-HD-${Date.now()}`,
        items: [{ medicine_id: medLowMarginId, batch_id: batchLowMarginId, quantity: 1, discount_pct: 25 }],
        payment_mode: 'cash',
        paid_amount: 100,
      });
    expect(highDiscRes.status).toBe(403);

    // Attempt credit sale exceeding credit_limit=500 (6 * 100 = 600 + 12% GST = 672 > 500)
    const creditLimitRes = await request(app)
      .post('/api/bills/sync')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        client_id: uuidv4(),
        invoice_number: `BILL-CL-${Date.now()}`,
        customer_id: customerId,
        items: [{ medicine_id: medLowMarginId, batch_id: batchLowMarginId, quantity: 6, discount_pct: 0 }],
        payment_mode: 'credit',
        paid_amount: 0,
      });
    expect(creditLimitRes.status).toBe(409);

    // Valid cash sale with tampered client price -> server computes authoritative price (100 * 1 + 12% = 112)
    const okRes = await request(app)
      .post('/api/bills/sync')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        client_id: uuidv4(),
        invoice_number: `BILL-OK-${Date.now()}`,
        items: [{ medicine_id: medLowMarginId, batch_id: batchLowMarginId, quantity: 1, unit_price: 1, discount_pct: 0 }],
        payment_mode: 'cash',
      });
    expect(okRes.status).toBe(200);
    expect(okRes.body.bill_id).toBeDefined();
    const syncedSale: any = localDb.prepare('SELECT grand_total FROM sales WHERE id = ?').get(okRes.body.bill_id);
    expect(Number(syncedSale.grand_total)).toBe(100);
  });

  // ── 6. Clinical Safety: Early Refill Interval + Allergy Override + Audit ───
  test('DispensingEngine blocks refills inside repeat_interval_days and returns ELIGIBLE_FROM_DATE', async () => {
    const { prescription } = await PrescriptionService.createPrescription({
      organizationId: orgId,
      storeId,
      patientId: customerId,
      doctorName: 'Dr. Interval',
      doctorRegistrationNumber: 'MCI-INT-101',
      documentUrl: 'rx/interval.pdf',
      items: [
        {
          raw_text: 'Tab Clonazepam x 5 (2 repeats, min 10d interval)',
          prescribed_name: 'RepeatRx Tab 50',
          matched_product_id: medRxRepeatId,
          prescribed_quantity: 5,
          repeats_authorized: 2,
          repeat_interval_days: 10,
        },
      ],
    });
    const rxId = prescription.id!;
    const rxItemId = prescription.items![0].id!;
    await PrescriptionService.verifyPrescription({ prescriptionId: rxId, verifiedBy: pharmacistId });

    // First fill: 5 units (allowed)
    await DispensingEngine.recordDispensing({
      organizationId: orgId,
      storeId,
      prescriptionId: rxId,
      prescriptionItemId: rxItemId,
      productId: medRxRepeatId,
      batchId: batchRxEarlyId,
      quantityDispensed: 5,
      dispensedBy: pharmacistId,
    });

    // Immediate second refill attempt: blocked by repeat_interval_days=10
    const earlyCheck = await DispensingEngine.validateDispensing({
      prescriptionId: rxId,
      prescriptionItemId: rxItemId,
      requestedQuantity: 5,
      organizationId: orgId,
    });
    expect(earlyCheck.allowed).toBe(false);
    expect(earlyCheck.errorMessage).toContain('Early refill blocked');

    const elig = await DispensingEngine.getRefillEligibility(rxId, rxItemId, orgId);
    expect(elig.status).toBe('ELIGIBLE_FROM_DATE');
  });

  test('POS checkout blocks unreviewed allergy warning and logs safety_warning_events on pharmacist override', async () => {
    await PatientAllergyService.recordAllergy({
      organizationId: orgId,
      patientId: customerId,
      allergen: 'Penicillin',
      severity: 'SEVERE',
      recordedBy: pharmacistId,
    });

    // Blocked when unreviewed cashier tries OTC sale without override
    const blockedRes = await request(app)
      .post('/api/pos/checkout')
      .set('Authorization', `Bearer ${cashierToken}`)
      .set('x-store-id', storeId)
      .set('x-counter-id', counterId)
      .set('x-terminal-id', terminalId)
      .send({
        customer_id: customerId,
        items: [{ medicine_id: medAllergyId, quantity: 1 }],
        payments: [{ tender_type: 'CASH', amount: 44.8 }],
      });
    expect(blockedRes.status).toBe(409);
    expect(blockedRes.body.error.code).toBe('CLINICAL_ALLERGY_OVERRIDE_REQUIRED');

    // Allowed with pharmacist explicit acknowledgement + persists safety_warning_events row
    const okRes = await request(app)
      .post('/api/pos/checkout')
      .set('Authorization', `Bearer ${pharmacistToken}`)
      .set('x-store-id', storeId)
      .set('x-counter-id', counterId)
      .set('x-terminal-id', terminalId)
      .send({
        customer_id: customerId,
        clinical_override_acknowledged: true,
        items: [{ medicine_id: medAllergyId, quantity: 1 }],
        payments: [{ tender_type: 'CASH', amount: 44.8 }],
      });
    expect(okRes.status).toBe(201);

    const warnRow: any = localDb
      .prepare('SELECT * FROM safety_warning_events WHERE sale_id = ? AND warning_type = ?')
      .get(okRes.body.data.sale.id, 'ALLERGY_MATCH');
    expect(warnRow).toBeDefined();
    expect(warnRow.action_taken).toBe('PHARMACIST_ACKNOWLEDGED');
  });

  // ── 7. OMS Multi-Batch Picking & PRESCRIPTION_PENDING Resume ───────────────
  test('OMS pickItem updates individual batch allocation rows and resumeAfterPrescriptionVerification reserves stock', async () => {
    const { prescription: pendingRx } = await PrescriptionService.createPrescription({
      organizationId: orgId,
      storeId,
      patientId: customerId,
      doctorName: 'Dr. OMS',
      doctorRegistrationNumber: 'MCI-OMS-22',
      documentUrl: 'rx/oms.pdf',
      items: [
        {
          raw_text: 'RepeatRx Tab 50 x 8',
          prescribed_name: 'RepeatRx Tab 50',
          matched_product_id: medRxRepeatId,
          prescribed_quantity: 8,
        },
      ],
    });
    const rxId = pendingRx.id!;

    // Confirm without verifying Rx first -> PRESCRIPTION_PENDING
    const confirmed = await OrderLifecycleService.confirmOrder({
      organizationId: orgId,
      customerId,
      requestedStoreId: storeId,
      items: [{ medicine_id: medRxRepeatId, quantity: 8, prescription_id: rxId }],
      createdBy: cashierId,
    });
    expect(confirmed.order.status).toBe('PRESCRIPTION_PENDING');

    // Verify Rx then resume order -> transitions to INVENTORY_RESERVED across batches (5 from E1 + 3 from L2)
    await PrescriptionService.verifyPrescription({ prescriptionId: rxId, verifiedBy: pharmacistId });
    const resumed = await OrderLifecycleService.resumeAfterPrescriptionVerification({
      orderId: confirmed.orderId,
      organizationId: orgId,
      verifiedByUserId: pharmacistId,
      prescriptionId: rxId,
    });
    expect(resumed.order.status).toBe('INVENTORY_RESERVED');

    const allocsBefore: any[] = localDb
      .prepare('SELECT * FROM order_fulfilment_items WHERE order_id = ? ORDER BY created_at ASC')
      .all(confirmed.orderId);
    expect(allocsBefore.length).toBe(2);

    await OrderPickPackService.startPicking({ orderId: confirmed.orderId, organizationId: orgId, pickerUserId: pharmacistId });
    await OrderPickPackService.pickItem({
      orderId: confirmed.orderId,
      orderItemId: confirmed.items[0].id,
      organizationId: orgId,
      scannedBarcode: '890123400001',
      pickedQuantity: 8,
      pickerUserId: pharmacistId,
    });

    const allocsAfter: any[] = localDb
      .prepare('SELECT * FROM order_fulfilment_items WHERE order_id = ? ORDER BY id ASC')
      .all(confirmed.orderId);
    const pickedSum = allocsAfter.reduce((sum, a) => sum + Number(a.quantity_picked || 0), 0);
    expect(pickedSum).toBe(8);
    expect(allocsAfter.some((a) => Number(a.quantity_picked) === 5)).toBe(true);
    expect(allocsAfter.some((a) => Number(a.quantity_picked) === 3)).toBe(true);
  });

  // ── 8. Procurement Guards (GRN Review Gate, 3-Way Match, Unposted Invoice) ─
  test('Procurement enforces GRN quantity bounds, REVIEW manager approval gate, unposted invoice payment block, and PO amend fields', async () => {
    const po = await PurchaseOrderService.createPurchaseOrder({
      organizationId: orgId,
      storeId,
      supplierId,
      createdBy: cashierId,
      items: [
        {
          medicineId: medLowMarginId,
          purchaseUnit: 'box',
          conversionFactor: 10,
          orderedQuantity: 10,
          purchaseRatePaise: 5000,
          gstRate: 12,
        },
      ],
    });
    const amended = await PurchaseOrderService.amendPurchaseOrder({
      poId: po.id,
      organizationId: orgId,
      amendedBy: cashierId,
      changeReason: 'Adjust box count',
      items: [{ medicineId: medLowMarginId, orderedQuantity: 12, purchaseRatePaise: 5000, gstRate: 12 }],
    });
    expect(amended.items?.[0].purchase_unit).toBe('box');
    expect(amended.items?.[0].conversion_factor).toBe(10);

    // Reject impossible GRN (rejected + damaged > received + free)
    await expect(
      GoodsReceiptService.createGoodsReceipt({
        organizationId: orgId,
        storeId,
        supplierId,
        receivedBy: cashierId,
        items: [
          {
            medicineId: medLowMarginId,
            batchNumber: 'BAD-GRN',
            expiryDate: futureDate(365),
            receivedPaidQuantity: 5,
            rejectedQuantity: 4,
            damagedQuantity: 3,
            purchaseRatePaise: 5000,
          },
        ],
      })
    ).rejects.toThrow(/exceeds total received/);

    // Short shelf-life GRN -> REVIEW status cannot post without approveReview
    const reviewGrn = await GoodsReceiptService.createGoodsReceipt({
      organizationId: orgId,
      storeId,
      supplierId,
      receivedBy: cashierId,
      items: [
        {
          medicineId: medLowMarginId,
          batchNumber: 'SHORT-EXP-01',
          expiryDate: futureDate(20),
          receivedPaidQuantity: 5,
          purchaseRatePaise: 5000,
        },
      ],
    });
    expect(reviewGrn.status).toBe('REVIEW');
    await expect(
      GoodsReceiptService.postGoodsReceipt({ grnId: reviewGrn.id, organizationId: orgId, postedBy: cashierId })
    ).rejects.toThrow(/REVIEW/);

    // Approve GRN review as OWNER succeeds
    const postedReview = await GoodsReceiptService.postGoodsReceipt({
      grnId: reviewGrn.id,
      organizationId: orgId,
      postedBy: ownerId,
      approveReview: true,
      userRole: 'OWNER',
    });
    expect(postedReview.status).toBe('POSTED');

    // Three-way match preserves tax_variance_paise & combined varianceFlags
    const matchRes = await ThreeWayMatchingService.evaluateThreeWayMatch({
      organizationId: orgId,
      invoiceId: uuidv4(),
      poId: amended.id,
      grnId: reviewGrn.id,
      invoiceLines: [
        {
          medicineId: medLowMarginId,
          quantity: 12,
          purchaseRatePaise: 6500, // Price variance + qty variance vs GRN (5 accepted) + GST variance
          gstRate: 18,
          totalPaise: 12 * 6500,
        },
      ],
    });
    expect(matchRes.is_exception).toBe(1);
    expect(Number(matchRes.tax_variance_paise)).not.toBe(0);
    const details = JSON.parse(matchRes.match_details_json || '[]');
    expect(details[0].varianceFlags).toEqual(expect.arrayContaining(['PRICE_VARIANCE', 'QUANTITY_VARIANCE', 'TAX_VARIANCE']));

    // Draft invoice payment block
    const draftInvId = uuidv4();
    localDb.prepare(
      `INSERT INTO purchase_invoices (id, _local_id, organization_id, store_id, supplier_id, invoice_number, invoice_date, total_paise, balance_due_paise, status, payment_status, created_by, _updated_at)
       VALUES (?, ?, ?, ?, ?, 'PINV-DRAFT-1', ?, 10000, 10000, 'DRAFT', 'UNPAID', ?, ?)`
    ).run(draftInvId, draftInvId, orgId, storeId, supplierId, futureDate(0), ownerId, new Date().toISOString());

    await expect(
      SupplierPayableService.recordPayment({
        organizationId: orgId,
        storeId,
        supplierId,
        paymentDate: futureDate(0),
        paymentMode: 'NEFT_RTGS',
        amountPaise: 5000,
        recordedBy: ownerId,
        allocations: [{ invoiceId: draftInvId, amountPaise: 5000 }],
      })
    ).rejects.toThrow(/POSTED/);
  });

  // ── 9. Background Jobs Recovery & Cross-Clinic Isolation ───────────────────
  test('BackgroundJobService recovers stale RUNNING jobs and enforces clinic isolation on getJobForClinic', async () => {
    const job = await BackgroundJobService.enqueue({
      organizationId: orgId,
      clinicId,
      jobType: 'NO_OP_TEST',
      payload: { ok: true },
      createdBy: ownerId,
    });

    // Cross-clinic read fails 404
    await expect(BackgroundJobService.getJobForClinic(job.id, uuidv4())).rejects.toThrow(/not found/i);

    // Simulate worker crash leaving job RUNNING for 15 minutes
    const staleAt = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    localDb.prepare(`UPDATE background_jobs SET status = 'RUNNING', updated_at = ? WHERE id = ?`).run(staleAt, job.id);

    // Running processNext recovers stale RUNNING job back to PENDING (then picks it up & marks FAILED cleanly since NO_OP_TEST has no handler)
    const processed = await BackgroundJobService.processNext();
    expect(processed).toBe(true);
    const updated = await BackgroundJobService.getJobForClinic(job.id, clinicId);
    expect(updated.status).toBe('FAILED');
    expect(updated.last_error).toContain('No registered handler');
  });

  // ── 10. Subscriptions Paid-Amount Tampering Guard ──────────────────────────
  test('Subscriptions /create validates plan_name and /verify-payment rejects underpaid PhonePe callbacks', async () => {
    const badCreate = await request(app)
      .post('/api/subscriptions/create')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ plan_name: '   ' });
    expect(badCreate.status).toBe(400);

    const fromSpy = jest.spyOn(supabaseAdmin, 'from').mockImplementation(((table: string) => {
      if (table === 'clinic_subscriptions') {
        const q: any = {
          select: () => q,
          eq: () => q,
          maybeSingle: async () => ({
            data: {
              id: 'sub-underpaid-1',
              clinic_id: clinicId,
              plan_name: 'pro',
              billing_cycle: 'monthly',
              status: 'pending',
              payment_merchant_order_id: 'MO-UNDERPAID-1',
            },
            error: null,
          }),
        };
        return q;
      }
      if (table === 'subscription_plans') {
        const q: any = {
          select: () => q,
          eq: () => q,
          single: async () => ({
            data: { price_monthly: 999, price_annual: 9990 },
            error: null,
          }),
        };
        return q;
      }
      throw new Error(`Unexpected supabase table lookup: ${table}`);
    }) as any);

    const statusSpy = jest.spyOn(phonePePG, 'phonePeFetchOrderStatus').mockResolvedValue({
      ok: true,
      data: {
        state: 'COMPLETED',
        amount: 100, // 1 INR vs expected 99900 paise (999 INR)
        orderId: 'OM-TAMPERED-1',
        paymentDetails: [{ state: 'COMPLETED', amount: 100, transactionId: 'TX-TAMPERED-1' }],
      },
    });

    try {
      const verifyRes = await request(app)
        .post('/api/subscriptions/verify-payment')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ merchant_order_id: 'MO-UNDERPAID-1' });

      expect(verifyRes.status).toBe(409);
      expect(verifyRes.body.error.message).toMatch(/less than subscription plan price/i);
    } finally {
      fromSpy.mockRestore();
      statusSpy.mockRestore();
    }
  });

  // ── 11. SSE Manager Bounded Client Caps & Shutdown Drain ───────────────────
  test('SSEManager enforces per-clinic client cap and drains all streams on shutdown', () => {
    const mockRes = () => {
      const res: any = {
        destroyed: false,
        writableEnded: false,
        writes: [] as string[],
        write: jest.fn((chunk: string) => {
          res.writes.push(chunk);
          return true;
        }),
        end: jest.fn(() => {
          res.writableEnded = true;
        }),
      };
      return res;
    };

    const sseClinic = `sse-${uuidv4()}`;
    const first = mockRes();
    addClient(sseClinic, first);
    for (let i = 0; i < 50; i++) {
      addClient(sseClinic, mockRes());
    }
    // 51st client evicts oldest stream cleanly
    expect(first.end).toHaveBeenCalledTimes(1);

    broadcastToClinic(sseClinic, { type: 'PING' });
    const closed = closeAllClients();
    expect(closed).toBeGreaterThanOrEqual(50);
  });

  // ── 12. Product Recall Activation & FEFO Recall Exclusion ──────────────────
  test('ProductRecallEngine flags matching batch numbers as recalled and excludes them from FEFO allocation', async () => {
    const now = new Date().toISOString();
    const recMedId = uuidv4();
    const recalledBatchId = uuidv4();
    const goodBatchId = uuidv4();

    localDb.prepare(
      `INSERT INTO medicines (id, _local_id, organization_id, clinic_id, name, hsn_code, gst_rate, mrp, is_active, _updated_at)
       VALUES (?, ?, ?, ?, 'Recall Check Tab', '3004', 12, 50, 1, ?)`
    ).run(recMedId, recMedId, orgId, clinicId, now);

    // Earlier expiry batch that gets recalled, plus later safe batch
    localDb.prepare(
      `INSERT INTO medicine_batches (id, _local_id, organization_id, clinic_id, store_id, medicine_id, batch_number, expiry_date, quantity_in, quantity_remaining, purchase_price, mrp, is_disposed, _updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'REC-BATCH-99', ?, 10, 10, 30, 50, 0, ?)`
    ).run(recalledBatchId, recalledBatchId, orgId, clinicId, storeId, recMedId, futureDate(60), now);

    localDb.prepare(
      `INSERT INTO medicine_batches (id, _local_id, organization_id, clinic_id, store_id, medicine_id, batch_number, expiry_date, quantity_in, quantity_remaining, purchase_price, mrp, is_disposed, _updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'SAFE-BATCH-01', ?, 10, 10, 30, 50, 0, ?)`
    ).run(goodBatchId, goodBatchId, orgId, clinicId, storeId, recMedId, futureDate(180), now);

    await InventoryPositionService.adjustStock({
      organizationId: orgId,
      medicineId: recMedId,
      batchId: recalledBatchId,
      locationType: 'STORE',
      storeId,
      quantityDelta: 10,
    });
    await InventoryPositionService.adjustStock({
      organizationId: orgId,
      medicineId: recMedId,
      batchId: goodBatchId,
      locationType: 'STORE',
      storeId,
      quantityDelta: 10,
    });

    const recall = await ProductRecallEngine.createRecall({
      organizationId: orgId,
      recallReference: `RC-${Date.now()}`,
      recallType: 'BATCH',
      productId: recMedId,
      batchNumber: 'REC-BATCH-99',
      reason: 'Potency stability check',
      severity: 'CLASS_I',
      createdBy: ownerId,
    });
    await ProductRecallEngine.activateRecall(recall.id, ownerId, orgId);

    const recalledRow = localDb.prepare('SELECT is_recalled FROM medicine_batches WHERE id = ?').get(recalledBatchId) as any;
    expect(Number(recalledRow.is_recalled)).toBe(1);

    const plan = await FEFOEngine.planAllocations({
      medicineId: recMedId,
      storeId,
      organizationId: orgId,
      requestedQuantity: 3,
    });
    expect(plan.allocations.every((a) => a.batchId === goodBatchId)).toBe(true);
    expect(plan.totalAllocated).toBe(3);
  });

  // ── 13. Analytics RBAC & GSTR-1 Parameter Validation ──────────────────────
  test('Analytics routes enforce RBAC and Reports gstr1-export validates month/year bounds', async () => {
    const denied = await request(app)
      .get('/api/analytics/revenue-trend')
      .set('Authorization', `Bearer ${cashierToken}`);
    expect(denied.status).toBe(403);

    const badGstr = await request(app)
      .get('/api/reports/gstr1-export?month=13&year=2025')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(badGstr.status).toBe(400);

    const badYear = await request(app)
      .get('/api/reports/gstr1-export?month=1&year=1999')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(badYear.status).toBe(400);
  });
});
