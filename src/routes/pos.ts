import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import { enforcePlan } from '../middleware/planEnforcement';
import { supervisorAuthRateLimit } from '../middleware/security';
import { POSSessionService } from '../services/posSession';
import { POSSearchService } from '../services/posSearch';
import { POSCartService } from '../services/posCart';
import { ParkedSalesService } from '../services/parkedSales';
import { SupervisorAuthService, type SupervisorActionType } from '../services/supervisorAuth';
import { ReturnsEngine } from '../services/returnsEngine';
import { DocumentNumberingService } from '../services/documentNumbering';
import { InventoryPositionService } from '../services/inventoryPosition';
import { CouponEngine } from '../services/commercial/couponEngine';
import { LoyaltyEngine } from '../services/commercial/loyaltyEngine';
import { PromotionEngine } from '../services/commercial/promotionEngine';
import { DefaultDrugKnowledgeProvider } from '../services/prescription/pharmacySafetyEngine';
import { DispensingEngine } from '../services/prescription/dispensingEngine';
import { Money } from '../lib/money';
import { afterPostgresCommit } from '../lib/postgresDb';
import { DailySalesSummaryService } from '../services/dailySalesSummary';
import { dbExecute, dbMutate, dbQuery, dbQueryOne, isPostgresActive, joinIdOrLocal, withDbTransaction } from '../lib/repo';
import { v4 as uuidv4 } from 'uuid';
import { AppError } from '../lib/appError';
import { logger } from '../lib/logger';

export const posRouter = Router();
const drugKnowledgeProvider = new DefaultDrugKnowledgeProvider();

async function resolveClinicIdForStore(
  organizationId: string,
  storeId: string,
  userClinicId?: string | null
): Promise<string | null> {
  const storeRow = await dbQueryOne<any>(
    'SELECT clinic_id FROM stores WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0 LIMIT 1',
    [storeId, storeId, organizationId]
  );
  if (storeRow?.clinic_id) return storeRow.clinic_id;
  if (userClinicId) return userClinicId;
  const clinicRow = await dbQueryOne<any>(
    'SELECT id FROM clinics WHERE organization_id = ? AND _deleted = 0 LIMIT 1',
    [organizationId]
  );
  return clinicRow?.id || null;
}

// ── 1. GET /api/pos/session ──────────────────────────────────────────────────
posRouter.get('/session', requireAuth, async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
      requestedStoreId: (req.headers['x-store-id'] as string) || (req.query.store_id as string) || null,
      requestedCounterId: (req.headers['x-counter-id'] as string) || (req.query.counter_id as string) || null,
      requestedTerminalId: (req.headers['x-terminal-id'] as string) || (req.query.terminal_id as string) || null,
      deviceUuid: (req.headers['x-device-uuid'] as string) || null,
    });
    res.json({ data: session });
  } catch (err) {
    next(err);
  }
});

// ── 2. GET /api/pos/search ───────────────────────────────────────────────────
posRouter.get('/search', requireAuth, async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
      requestedStoreId: (req.headers['x-store-id'] as string) || (req.query.store_id as string) || null,
    });

    const query = (req.query.q as string) || '';
    const barcode = (req.query.barcode as string) || '';
    const limit = Math.max(1, Math.min(parseInt(req.query.limit as string) || 25, 100));

    const data = await POSSearchService.search({
      query,
      barcode,
      organizationId: session.organizationId,
      storeId: session.storeId,
      limit,
    });

    res.json(data);
  } catch (err) {
    next(err);
  }
});

// ── 3. POST /api/pos/quote ───────────────────────────────────────────────────
posRouter.post('/quote', requireAuth, async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
      requestedStoreId: req.body.store_id || (req.headers['x-store-id'] as string) || null,
      requestedCounterId: req.body.counter_id || (req.headers['x-counter-id'] as string) || null,
      requestedTerminalId: req.body.terminal_id || (req.headers['x-terminal-id'] as string) || null,
    });

    const {
      items,
      customer_id,
      coupon_code,
      redeem_loyalty_credits,
      bill_discount,
      paid_amount,
      is_interstate,
      is_offline,
    } = req.body;

    const quote = await POSCartService.generateQuote({
      items: items || [],
      organizationId: session.organizationId,
      storeId: session.storeId,
      counterId: session.counterId,
      terminalId: session.terminalId,
      customerId: customer_id || null,
      couponCode: coupon_code || null,
      redeemLoyaltyCredits: Number(redeem_loyalty_credits || 0),
      billDiscount: Number(bill_discount || 0),
      paidAmount: Number(paid_amount || 0),
      isInterstate: Boolean(is_interstate),
      isOffline: Boolean(is_offline),
    });

    const clinicalSafety = await drugKnowledgeProvider.evaluateClinicalSafety({
      organizationId: session.organizationId,
      patientId: customer_id || null,
      cartItems: quote.lines.map((l) => ({
        medicineId: l.medicineId,
        medicineName: l.medicineName,
        composition: l.composition,
      })),
    });

    res.json({ data: { ...quote, clinicalSafety } });
  } catch (err) {
    next(err);
  }
});

// ── 4. POST /api/pos/checkout ────────────────────────────────────────────────
posRouter.post(
  '/checkout',
  requireAuth,
  enforcePlan,
  requireRole('CASHIER', 'PHARMACIST', 'OWNER', 'STORE_MANAGER', 'ADMIN', 'SUPER_ADMIN'),
  async (req, res, next) => {
    try {
      const session = await POSSessionService.resolveSession({
        userId: req.user!.id,
        clinicId: req.user!.clinic_id,
        requestedStoreId: req.body.store_id || (req.headers['x-store-id'] as string) || null,
        requestedCounterId: req.body.counter_id || (req.headers['x-counter-id'] as string) || null,
        requestedTerminalId: req.body.terminal_id || (req.headers['x-terminal-id'] as string) || null,
        deviceUuid: (req.headers['x-device-uuid'] as string) || null,
      });

      const idempotencyKey =
        (req.headers['x-idempotency-key'] as string) || req.body.idempotency_key || req.body._local_id;

      // Tenant-scoped Idempotency Check: return original sale if repeated
      if (idempotencyKey) {
        const existingSale = await dbQueryOne<any>(
          `SELECT * FROM sales
           WHERE organization_id = ?
             AND (idempotency_key = ? OR _local_id = ?)
             AND _deleted = 0
           LIMIT 1`,
          [session.organizationId, idempotencyKey, idempotencyKey]
        );

        if (existingSale) {
          const existingSaleId = existingSale.id || existingSale._local_id;
          const [saleItems, paymentTxs, snapshot] = await Promise.all([
            dbQuery<any>('SELECT * FROM sale_items WHERE sale_id = ? AND _deleted = 0', [existingSaleId]),
            dbQuery<any>('SELECT * FROM payment_transactions WHERE sale_id = ? AND _deleted = 0', [existingSaleId]),
            dbQueryOne<any>('SELECT * FROM sale_commercial_snapshots WHERE sale_id = ? LIMIT 1', [existingSaleId]),
          ]);
          return res.json({
            data: {
              ...existingSale,
              sale_items: saleItems,
              payment_transactions: paymentTxs,
              commercial_snapshot: snapshot,
              is_idempotent_replay: true,
            },
          });
        }
      }

      const {
        items,
        customer_id,
        doctor_name,
        doctor_registration_number,
        prescription_number,
        prescription_image_url,
        prescription_id,
        coupon_code,
        redeem_loyalty_credits = 0,
        bill_discount = 0,
        payments = [],
        park_id,
        is_interstate = false,
        is_offline = false,
        supervisor_auth_id,
      } = req.body;

      if (!items || !Array.isArray(items) || items.length === 0) {
        throw new AppError(400, 'Cart is empty. Add at least one product.', 'EMPTY_CART');
      }

      if (customer_id) {
        const customerRow = await dbQueryOne<any>(
          `SELECT id FROM customers
           WHERE (id = ? OR _local_id = ?) AND _deleted = 0
             AND (
               organization_id = ?
               OR clinic_id IN (SELECT id FROM clinics WHERE organization_id = ?)
               OR clinic_id = ?
             )
           LIMIT 1`,
          [customer_id, customer_id, session.organizationId, session.organizationId, session.organizationId]
        );
        if (!customerRow) {
          throw new AppError(404, 'Customer not found in this organization', 'CUSTOMER_NOT_FOUND');
        }
      }

      // 1. Generate Authoritative Server Quote
      const quote = await POSCartService.generateQuote({
        items,
        organizationId: session.organizationId,
        storeId: session.storeId,
        counterId: session.counterId,
        terminalId: session.terminalId,
        customerId: customer_id || null,
        couponCode: coupon_code || null,
        redeemLoyaltyCredits: Number(redeem_loyalty_credits || 0),
        billDiscount: Number(bill_discount || 0),
        isInterstate: Boolean(is_interstate),
        isOffline: Boolean(is_offline),
      });

      const clinicalSafety = await drugKnowledgeProvider.evaluateClinicalSafety({
        organizationId: session.organizationId,
        patientId: customer_id || null,
        cartItems: quote.lines.map((l) => ({
          medicineId: l.medicineId,
          medicineName: l.medicineName,
          composition: l.composition,
        })),
      });

      const hasClinicalAllergy = clinicalSafety.allergyWarnings.length > 0;
      const callerRole = String(req.user?.role || '').toUpperCase();
      const isClinicianOverride =
        Boolean(req.body.clinical_override_acknowledged) &&
        ['PHARMACIST', 'OWNER', 'ADMIN', 'STORE_MANAGER', 'SUPER_ADMIN'].includes(callerRole);

      if (quote.requiresSupervisorApproval && !supervisor_auth_id) {
        throw new AppError(
          403,
          `Supervisor authorization required: ${quote.approvalReasons.join(', ')}`,
          'SUPERVISOR_APPROVAL_REQUIRED'
        );
      }

      // 1b. Prescription Gating Verification for Rx-Required Cart Items (tenant-scoped)
      const rxLinksMap = new Map<string, { rxId: string; rxItemId: string }>();
      if (quote.hasPrescriptionMedication) {
        for (const line of quote.lines) {
          if (line.prescriptionRequired) {
            let matchedRx: any = null;
            let matchedItem: any = null;

            if (prescription_id) {
              matchedRx = await dbQueryOne<any>(
                `SELECT * FROM prescriptions
                 WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0 LIMIT 1`,
                [prescription_id, prescription_id, session.organizationId]
              );
              if (matchedRx) {
                matchedItem = await dbQueryOne<any>(
                  `SELECT * FROM prescription_items
                   WHERE prescription_id = ?
                     AND (matched_product_id = ? OR prescribed_name = ?)
                     AND _deleted = 0
                   LIMIT 1`,
                  [matchedRx.id || matchedRx._local_id, line.medicineId, line.medicineName]
                );
              }
            }

            if (!matchedItem && customer_id) {
              const rxRow = await dbQueryOne<any>(
                `SELECT p.*, pi.id as rx_item_id
                 FROM prescriptions p
                 JOIN prescription_items pi ON ${joinIdOrLocal('pi.prescription_id', 'p.id', 'p._local_id')}
                 WHERE p.organization_id = ?
                   AND p.patient_id = ?
                   AND (pi.matched_product_id = ? OR pi.prescribed_name = ?)
                   AND p.verification_status = 'VERIFIED'
                   AND p._deleted = 0 AND pi._deleted = 0
                 ORDER BY p.created_at DESC LIMIT 1`,
                [session.organizationId, customer_id, line.medicineId, line.medicineName]
              );

              if (rxRow) {
                matchedRx = rxRow;
                matchedItem = { id: rxRow.rx_item_id };
              }
            }

            if (!matchedRx || matchedRx.verification_status !== 'VERIFIED' || !matchedItem) {
              throw new AppError(
                400,
                `Verified prescription required for '${line.medicineName}'. Please upload and verify prescription before dispensing.`,
                'PRESCRIPTION_REQUIRED'
              );
            }
            if (['REJECTED', 'CANCELLED', 'EXPIRED'].includes(String(matchedRx.status || ''))) {
              throw new AppError(409, `Prescription status '${matchedRx.status}' cannot be dispensed`, 'INVALID_RX_STATE');
            }
            if (matchedRx.valid_from && new Date(matchedRx.valid_from).getTime() > Date.now()) {
              throw new AppError(409, 'Prescription is not yet valid for dispensing', 'RX_NOT_YET_VALID');
            }
            if (matchedRx.valid_until && new Date(matchedRx.valid_until).getTime() < Date.now()) {
              throw new AppError(409, 'Prescription has expired', 'RX_EXPIRED');
            }
            if (customer_id && matchedRx.patient_id && matchedRx.patient_id !== customer_id) {
              throw new AppError(403, 'Prescription belongs to a different patient', 'RX_PATIENT_MISMATCH');
            }

            rxLinksMap.set(line.medicineId, {
              rxId: matchedRx.id || matchedRx._local_id,
              rxItemId: matchedItem.id || matchedItem._local_id,
            });
          }
        }
      }

      if (hasClinicalAllergy && !supervisor_auth_id && !isClinicianOverride) {
        const unverifiedAllergicItem = clinicalSafety.allergyWarnings.some((aw) => {
          const line = quote.lines.find((l) => l.medicineName === aw.medicineName);
          return !line || !rxLinksMap.has(line.medicineId);
        });
        if (unverifiedAllergicItem) {
          throw new AppError(
            409,
            `Patient allergy warning detected (${clinicalSafety.allergyWarnings.map((w) => w.matchedAllergen).join(', ')}). Pharmacist acknowledgement or supervisor authorization is required.`,
            'CLINICAL_ALLERGY_OVERRIDE_REQUIRED'
          );
        }
      }

      // 2. Validate Payment Tender Totals (CREDIT is deferred receivable, not immediate payment)
      let immediatePaidPaise = 0;
      const paymentTxsInput: any[] =
        Array.isArray(payments) && payments.length > 0
          ? payments
          : [{ tender_type: req.body.payment_mode || 'CASH', amount: quote.grandTotal }];

      for (const p of paymentTxsInput) {
        const amt = Number(p.amount || 0);
        if (!Number.isFinite(amt) || amt < 0) {
          throw new AppError(400, 'Payment amount cannot be negative', 'INVALID_PAYMENT_AMOUNT');
        }
        const tenderType = String(p.tender_type || 'CASH').toUpperCase();
        if (tenderType !== 'CREDIT') {
          immediatePaidPaise += Money.toPaise(amt);
        }
      }

      const immediatePaid = Money.toRupees(immediatePaidPaise);
      const balanceDuePaise = Math.max(0, quote.grandTotalPaise - immediatePaidPaise);
      const changeReturnedPaise = Math.max(0, immediatePaidPaise - quote.grandTotalPaise);
      const changeReturned = Money.toRupees(changeReturnedPaise);

      if (balanceDuePaise > 0 && !customer_id) {
        throw new AppError(
          400,
          `Payment total (₹${immediatePaid}) is less than grand total (₹${quote.grandTotal}). Anonymous credit sales are prohibited.`,
          'INCOMPLETE_PAYMENT'
        );
      }

      const resolvedClinicId = await resolveClinicIdForStore(
        session.organizationId,
        session.storeId,
        req.user!.clinic_id
      );

      // 3. Atomic Database Transaction Execution
      const result = await withDbTransaction(async () => {
        const saleId = uuidv4();

        let lockedCustomer: any = null;
        let requiresCreditOverride = false;
        if (customer_id) {
          lockedCustomer = await dbQueryOne<any>(
            `SELECT id, _local_id, credit_limit, outstanding_balance, gstin
             FROM customers
             WHERE (id = ? OR _local_id = ?) AND _deleted = 0
               AND (
                 organization_id = ?
                 OR clinic_id IN (SELECT id FROM clinics WHERE organization_id = ?)
                 OR clinic_id = ?
               )
             LIMIT 1${isPostgresActive() ? ' FOR UPDATE' : ''}`,
            [customer_id, customer_id, session.organizationId, session.organizationId, session.organizationId]
          );
          if (!lockedCustomer) {
            throw new AppError(404, 'Customer not found in this organization', 'CUSTOMER_NOT_FOUND');
          }
          if (balanceDuePaise > 0) {
            const creditLimitPaise = Money.toPaise(Number(lockedCustomer.credit_limit || 0));
            const currentOutstandingPaise = Money.toPaise(Number(lockedCustomer.outstanding_balance || 0));
            if (creditLimitPaise > 0 && currentOutstandingPaise + balanceDuePaise > creditLimitPaise) {
              if (!supervisor_auth_id) {
                throw new AppError(
                  409,
                  'Customer credit limit exceeded',
                  'CREDIT_LIMIT_EXCEEDED'
                );
              }
              requiresCreditOverride = true;
            }
          }
        }

        if (quote.requiresSupervisorApproval || requiresCreditOverride || supervisor_auth_id) {
          const dynamicActionTypes = new Set<SupervisorActionType>();
          const reasonsText = (quote.approvalReasons || []).join(' ').toLowerCase();
          if (reasonsText.includes('discount')) dynamicActionTypes.add('HIGH_DISCOUNT');
          if (reasonsText.includes('mrp') || reasonsText.includes('price') || reasonsText.includes('margin')) {
            dynamicActionTypes.add('PRICE_OVERRIDE');
            dynamicActionTypes.add('HIGH_DISCOUNT');
          }
          if (reasonsText.includes('expiry') || quote.hasNearExpiryMedication) {
            dynamicActionTypes.add('NEAR_EXPIRY_SALE');
          }
          if (reasonsText.includes('credit') || requiresCreditOverride) {
            dynamicActionTypes.add('CREDIT_LIMIT_OVERRIDE');
          }
          if (hasClinicalAllergy) {
            dynamicActionTypes.add('CLINICAL_OVERRIDE');
          }
          if (items.some((it: any) => Boolean(it.batch_id))) {
            dynamicActionTypes.add('BATCH_OVERRIDE');
          }
          if (dynamicActionTypes.size === 0) {
            dynamicActionTypes.add('HIGH_DISCOUNT');
            dynamicActionTypes.add('PRICE_OVERRIDE');
          }

          await SupervisorAuthService.verifyAndConsume({
            authId: supervisor_auth_id,
            organizationId: session.organizationId,
            storeId: session.storeId,
            consumedSaleId: saleId,
            allowedActionTypes: [...dynamicActionTypes],
          });
        }

        const invoiceNumber = await DocumentNumberingService.generate({
          organizationId: session.organizationId,
          storeId: session.storeId,
          documentType: 'SALE_INVOICE',
        });

        const saleRecord = await dbMutate({
          table: 'sales',
          operation: 'INSERT',
          data: {
            id: saleId,
            _local_id: saleId,
            organization_id: session.organizationId,
            store_id: session.storeId,
            counter_id: session.counterId,
            terminal_id: session.terminalId,
            ...(resolvedClinicId ? { clinic_id: resolvedClinicId } : {}),
            customer_id: customer_id || null,
            customer_gstin: lockedCustomer?.gstin || null,
            invoice_number: invoiceNumber,
            doctor_name: doctor_name || null,
            doctor_registration_number: doctor_registration_number || null,
            prescription_number: prescription_number || null,
            prescription_image_url: prescription_image_url || null,
            prescription_required: isPostgresActive()
              ? Boolean(quote.hasPrescriptionMedication)
              : quote.hasPrescriptionMedication
                ? 1
                : 0,
            idempotency_key: idempotencyKey || null,
            subtotal: quote.subtotal,
            discount: quote.totalDiscount,
            gst_amount: quote.totalGst,
            cgst_amount: quote.cgst,
            sgst_amount: quote.sgst,
            igst_amount: quote.igst,
            is_interstate: isPostgresActive() ? Boolean(is_interstate) : is_interstate ? 1 : 0,
            net_amount: quote.grandTotal,
            grand_total: quote.grandTotal,
            paid_amount: Money.toRupees(Math.min(immediatePaidPaise, quote.grandTotalPaise)),
            balance_due: Money.toRupees(balanceDuePaise),
            payment_mode: paymentTxsInput.length === 1 ? String(paymentTxsInput[0].tender_type || 'cash').toLowerCase() : 'mixed',
            payment_status: balanceDuePaise === 0 ? 'paid' : immediatePaidPaise > 0 ? 'partial' : 'credit',
            served_by: session.userId,
          },
        });

        const insertedItems: any[] = [];
        const insertedAllocations: any[] = [];

        for (const line of quote.lines) {
          const saleItemId = uuidv4();
          const primaryBatchId = line.batchAllocations[0]?.batchId || null;

          const saleItem = await dbMutate({
            table: 'sale_items',
            operation: 'INSERT',
            data: {
              id: saleItemId,
              _local_id: saleItemId,
              organization_id: session.organizationId,
              store_id: session.storeId,
              ...(resolvedClinicId ? { clinic_id: resolvedClinicId } : {}),
              sale_id: saleId,
              medicine_id: line.medicineId,
              batch_id: primaryBatchId,
              quantity: line.requestedQuantity,
              unit_type: line.unitType,
              conversion_factor: line.conversionFactor,
              base_quantity: line.baseQuantity,
              mrp_paise: line.pricing.mrpPaise,
              unit_price_paise: line.pricing.unitSellingPricePaise,
              discount_amount_paise: line.pricing.discountAmountPaise,
              taxable_amount_paise: line.pricing.taxableAmountPaise,
              tax_amount_paise: line.pricing.taxAmountPaise,
              cgst_amount: Money.toRupees(line.pricing.cgstPaise),
              sgst_amount: Money.toRupees(line.pricing.sgstPaise),
              igst_amount: Money.toRupees(line.pricing.igstPaise),
              schedule_type: line.scheduleClassification,
              is_prescription_required: isPostgresActive()
                ? Boolean(line.prescriptionRequired)
                : line.prescriptionRequired
                  ? 1
                  : 0,
              unit_price: line.pricing.unitSellingPrice,
              mrp: line.pricing.mrp,
              discount_pct: line.pricing.discountPct,
              gst_rate: line.pricing.gstRate,
              total: line.pricing.lineTotal,
            },
          });
          insertedItems.push(saleItem);

          for (const alloc of line.batchAllocations) {
            const allocId = uuidv4();
            const allocRecord = await dbMutate({
              table: 'sale_batch_allocations',
              operation: 'INSERT',
              data: {
                id: allocId,
                _local_id: allocId,
                organization_id: session.organizationId,
                store_id: session.storeId,
                sale_id: saleId,
                sale_item_id: saleItemId,
                medicine_id: line.medicineId,
                batch_id: alloc.batchId,
                allocated_quantity: alloc.allocatedQuantity,
                base_quantity: alloc.allocatedQuantity,
                unit_type: line.unitType,
                unit_price: alloc.mrp,
                cost_price: alloc.purchasePrice,
              },
            });
            insertedAllocations.push(allocRecord);

            const batchRow = await dbQueryOne<any>(
              `SELECT id, _local_id, quantity_remaining FROM medicine_batches
               WHERE (id = ? OR _local_id = ?) AND _deleted = 0
               LIMIT 1${isPostgresActive() ? ' FOR UPDATE' : ''}`,
              [alloc.batchId, alloc.batchId]
            );

            const currentStock = Number(batchRow?.quantity_remaining || 0);
            if (!batchRow || currentStock < alloc.allocatedQuantity) {
              throw new AppError(
                409,
                `Stock conflict during checkout: Batch ${alloc.batchNumber} has only ${currentStock} remaining, attempted to sell ${alloc.allocatedQuantity}`,
                'STOCK_CHECKOUT_RACE_CONFLICT'
              );
            }

            const decRes = await dbExecute(
              `UPDATE medicine_batches
               SET quantity_remaining = quantity_remaining - ?
               WHERE (id = ? OR _local_id = ?) AND quantity_remaining >= ?`,
              [alloc.allocatedQuantity, alloc.batchId, alloc.batchId, alloc.allocatedQuantity]
            );
            if (decRes.changes !== 1) {
              throw new AppError(
                409,
                `Concurrent stock conflict on batch ${alloc.batchNumber}`,
                'STOCK_CHECKOUT_RACE_CONFLICT'
              );
            }

            const newStock = currentStock - alloc.allocatedQuantity;

            try {
              await InventoryPositionService.adjustStock({
                organizationId: session.organizationId,
                medicineId: line.medicineId,
                batchId: alloc.batchId,
                locationType: 'STORE',
                storeId: session.storeId,
                quantityDelta: -alloc.allocatedQuantity,
              });
            } catch {
              await InventoryPositionService.getOrCreatePosition({
                organizationId: session.organizationId,
                medicineId: line.medicineId,
                batchId: alloc.batchId,
                locationType: 'STORE',
                storeId: session.storeId,
                initialStock: newStock,
              });
            }

            await dbMutate({
              table: 'stock_ledger',
              operation: 'INSERT',
              data: {
                id: uuidv4(),
                organization_id: session.organizationId,
                store_id: session.storeId,
                counter_id: session.counterId,
                terminal_id: session.terminalId,
                ...(resolvedClinicId ? { clinic_id: resolvedClinicId } : {}),
                medicine_id: line.medicineId,
                batch_id: alloc.batchId,
                movement_type: 'SALE',
                quantity_delta: -alloc.allocatedQuantity,
                balance_after: newStock,
                reference_id: saleId,
                performed_by: session.userId,
              },
            });

            if (line.prescriptionRequired && rxLinksMap.has(line.medicineId)) {
              const rxInfo = rxLinksMap.get(line.medicineId)!;
              await DispensingEngine.recordDispensing({
                organizationId: session.organizationId,
                storeId: session.storeId,
                terminalId: session.terminalId,
                prescriptionId: rxInfo.rxId,
                prescriptionItemId: rxInfo.rxItemId,
                saleId,
                saleItemId,
                productId: line.medicineId,
                batchId: alloc.batchId,
                quantityDispensed: alloc.allocatedQuantity,
                dispensedBy: session.userId,
              });
            }
          }
        }

        const insertedPayments: any[] = [];
        for (const p of paymentTxsInput) {
          const txId = uuidv4();
          const tenderType = (p.tender_type || 'CASH').toUpperCase();
          const amt = Number(p.amount || 0);
          const pRecord = await dbMutate({
            table: 'payment_transactions',
            operation: 'INSERT',
            data: {
              id: txId,
              _local_id: txId,
              organization_id: session.organizationId,
              store_id: session.storeId,
              terminal_id: session.terminalId,
              sale_id: saleId,
              tender_type: tenderType,
              amount: amt,
              amount_paise: Money.toPaise(amt),
              reference_number: p.reference_number || null,
              status: 'COMPLETED',
              provider: p.provider || 'MANUAL_CONFIRMED',
              change_returned_paise: tenderType === 'CASH' ? changeReturnedPaise : 0,
            },
          });
          insertedPayments.push(pRecord);
        }

        const snapshotId = uuidv4();
        const commercialSnapshot = await dbMutate({
          table: 'sale_commercial_snapshots',
          operation: 'INSERT',
          data: {
            id: snapshotId,
            _local_id: snapshotId,
            organization_id: session.organizationId,
            store_id: session.storeId,
            sale_id: saleId,
            mrp_total_paise: quote.mrpTotalPaise,
            base_total_paise: quote.basePriceTotalPaise,
            promo_discount_paise: quote.promotionDiscountPaise,
            coupon_discount_paise: quote.couponDiscountPaise,
            member_discount_paise: quote.membershipDiscountPaise,
            manual_discount_paise: quote.manualDiscountPaise,
            loyalty_redeemed_paise: quote.loyaltyRedeemedPaise,
            loyalty_earned_credits: quote.loyaltyCreditsEarnable,
            total_savings_paise: quote.totalSavingsPaise,
            gross_margin_paise: quote.overallGrossMarginPaise,
            gross_margin_pct: quote.overallGrossMarginPct,
            applied_rules_json: JSON.stringify({
              appliedPromotions: quote.appliedPromotions,
              couponValidation: quote.couponValidation,
              customerMembership: quote.customerMembership,
              customerGroupName: quote.customerGroupName,
            }),
          },
        });

        if (quote.appliedPromotions && quote.appliedPromotions.length > 0) {
          await PromotionEngine.recordApplications({
            organizationId: session.organizationId,
            storeId: session.storeId,
            saleId,
            applications: quote.appliedPromotions,
          });
        }

        if (quote.couponValidation?.isValid && quote.couponValidation.coupon) {
          const cpnId = quote.couponValidation.coupon.id || quote.couponValidation.coupon._local_id!;
          await CouponEngine.redeemCoupon({
            organizationId: session.organizationId,
            couponId: cpnId,
            customerId: customer_id || null,
            saleId,
            discountAmountPaise: quote.couponDiscountPaise,
          });
        }

        if (quote.loyaltyCreditsRedeemed > 0 && customer_id) {
          await LoyaltyEngine.recordTransaction({
            organizationId: session.organizationId,
            customerId: customer_id,
            transactionType: 'REDEEM',
            credits: -quote.loyaltyCreditsRedeemed,
            monetaryValuePaise: quote.loyaltyRedeemedPaise,
            saleId,
            notes: `Redemption of ${quote.loyaltyCreditsRedeemed} credits on sale invoice #${invoiceNumber}`,
            idempotencyKey: `redeem_${saleId}`,
          });
        }

        if (customer_id && balanceDuePaise > 0) {
          await dbExecute(
            `UPDATE customers
             SET outstanding_balance = COALESCE(outstanding_balance, 0) + ?
             WHERE (id = ? OR _local_id = ?) AND _deleted = 0
               AND (organization_id = ? OR clinic_id IN (SELECT id FROM clinics WHERE organization_id = ?) OR clinic_id = ?)`,
            [
              Money.toRupees(balanceDuePaise),
              customer_id,
              customer_id,
              session.organizationId,
              session.organizationId,
              session.organizationId,
            ]
          );
        }

        if (park_id) {
          await dbMutate({
            table: 'parked_sales',
            operation: 'UPDATE',
            data: {
              _local_id: park_id,
              status: 'COMPLETED',
            },
            whereScope: { organization_id: session.organizationId },
          });
        }

        if (customer_id && quote.loyaltyCreditsEarnable > 0) {
          await LoyaltyEngine.recordTransaction({
            organizationId: session.organizationId,
            customerId: customer_id,
            transactionType: 'EARN',
            credits: quote.loyaltyCreditsEarnable,
            monetaryValuePaise: quote.grandTotalPaise,
            saleId,
            notes: `Earned ${quote.loyaltyCreditsEarnable} credits on sale #${invoiceNumber}`,
            idempotencyKey: `earn_${saleId}`,
          });
        }

        // Persist pharmacy clinical safety warnings (allergy / duplicate active ingredient) in immutable audit log
        for (const aw of clinicalSafety.allergyWarnings) {
          const warnId = uuidv4();
          await dbMutate({
            table: 'safety_warning_events',
            operation: 'INSERT',
            data: {
              id: warnId,
              _local_id: warnId,
              organization_id: session.organizationId,
              store_id: session.storeId,
              prescription_id: prescription_id || null,
              sale_id: saleId,
              warning_type: 'ALLERGY_MATCH',
              severity: 'HIGH',
              warning_text: aw.warningMessage,
              acknowledged_by: session.userId,
              acknowledged_at: new Date().toISOString(),
              action_taken: supervisor_auth_id ? 'SUPERVISOR_OVERRIDE' : 'PHARMACIST_ACKNOWLEDGED',
              reason: `Override during POS checkout #${invoiceNumber}`,
            },
          });
        }
        if (clinicalSafety.duplicateIngredientWarning.hasDuplicate && clinicalSafety.duplicateIngredientWarning.warningMessage) {
          const dupId = uuidv4();
          await dbMutate({
            table: 'safety_warning_events',
            operation: 'INSERT',
            data: {
              id: dupId,
              _local_id: dupId,
              organization_id: session.organizationId,
              store_id: session.storeId,
              prescription_id: prescription_id || null,
              sale_id: saleId,
              warning_type: 'DUPLICATE_INGREDIENT',
              severity: 'MODERATE',
              warning_text: clinicalSafety.duplicateIngredientWarning.warningMessage,
              acknowledged_by: session.userId,
              acknowledged_at: new Date().toISOString(),
              action_taken: 'PROCEEDED_WITH_WARNING',
              reason: `Proceeded during POS checkout #${invoiceNumber}`,
            },
          });
        }

        if (isPostgresActive()) {
          afterPostgresCommit(() => {
            void DailySalesSummaryService.refresh();
          });
        }

        return {
          sale: saleRecord,
          items: insertedItems,
          batch_allocations: insertedAllocations,
          payment_transactions: insertedPayments,
          commercial_snapshot: commercialSnapshot,
          change_returned: changeReturned,
          balance_due: Money.toRupees(balanceDuePaise),
          clinical_safety: clinicalSafety,
        };
      });

      res.status(201).json({ data: result });
    } catch (err) {
      next(err);
    }
  }
);

// ── 5. POST /api/pos/park ────────────────────────────────────────────────────
posRouter.post('/park', requireAuth, enforcePlan, async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
      requestedStoreId: req.body.store_id || (req.headers['x-store-id'] as string) || null,
      requestedCounterId: req.body.counter_id || (req.headers['x-counter-id'] as string) || null,
      requestedTerminalId: req.body.terminal_id || (req.headers['x-terminal-id'] as string) || null,
    });

    const { cart, customer, totals, notes, expires_in_minutes } = req.body;

    const parked = await ParkedSalesService.parkSale({
      organizationId: session.organizationId,
      storeId: session.storeId,
      counterId: session.counterId,
      terminalId: session.terminalId,
      cashierId: session.userId,
      customerId: customer?.id || null,
      cartSnapshot: cart || [],
      customerSnapshot: customer || {},
      totalsSnapshot: totals || {},
      notes: notes || '',
      expiresInMinutes: expires_in_minutes,
    });

    res.status(201).json({ data: parked });
  } catch (err) {
    next(err);
  }
});

// ── 6. GET /api/pos/parked ───────────────────────────────────────────────────
posRouter.get('/parked', requireAuth, async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
      requestedStoreId: (req.headers['x-store-id'] as string) || (req.query.store_id as string) || null,
    });

    const list = await ParkedSalesService.listParked(session.storeId, session.organizationId);
    res.json({ data: list });
  } catch (err) {
    next(err);
  }
});

// ── 7. POST /api/pos/parked/:id/resume ───────────────────────────────────────
posRouter.post('/parked/:id/resume', requireAuth, async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
      requestedStoreId: (req.headers['x-store-id'] as string) || (req.query.store_id as string) || null,
      requestedCounterId: (req.headers['x-counter-id'] as string) || null,
      requestedTerminalId: (req.headers['x-terminal-id'] as string) || null,
    });

    const resumed = await ParkedSalesService.resumeParked({
      parkedId: req.params.id,
      storeId: session.storeId,
      organizationId: session.organizationId,
      resumingCounterId: session.counterId,
      resumingTerminalId: session.terminalId,
      resumingUserId: session.userId,
    });

    res.json({ data: resumed });
  } catch (err) {
    next(err);
  }
});

// ── 8. POST /api/pos/parked/:id/cancel ───────────────────────────────────────
posRouter.post('/parked/:id/cancel', requireAuth, async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
      requestedStoreId: (req.headers['x-store-id'] as string) || (req.query.store_id as string) || null,
    });

    const result = await ParkedSalesService.cancelParked(req.params.id, session.storeId, session.organizationId);
    res.json({ data: result });
  } catch (err) {
    next(err);
  }
});

// ── 9. POST /api/pos/returns/quote ──────────────────────────────────────────
posRouter.post('/returns/quote', requireAuth, async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
      requestedStoreId: req.body.store_id || (req.headers['x-store-id'] as string) || null,
    });

    const { original_sale_id, items } = req.body;
    const quote = await ReturnsEngine.quoteReturn({
      originalSaleId: original_sale_id,
      items: items || [],
      organizationId: session.organizationId,
      storeId: session.storeId,
    });
    res.json({ data: quote });
  } catch (err) {
    next(err);
  }
});

// ── 10. POST /api/pos/returns ───────────────────────────────────────────────
posRouter.post(
  '/returns',
  requireAuth,
  enforcePlan,
  requireRole('PHARMACIST', 'STORE_MANAGER', 'OWNER', 'ADMIN', 'SUPER_ADMIN'),
  async (req, res, next) => {
    try {
      const session = await POSSessionService.resolveSession({
        userId: req.user!.id,
        clinicId: req.user!.clinic_id,
        requestedStoreId: req.body.store_id || (req.headers['x-store-id'] as string) || null,
        requestedCounterId: req.body.counter_id || (req.headers['x-counter-id'] as string) || null,
        requestedTerminalId: req.body.terminal_id || (req.headers['x-terminal-id'] as string) || null,
      });

      const { original_sale_id, items, refund_method, refund_reference, supervisor_auth_id } = req.body;

      const result = await withDbTransaction(async () => {
        const retResult = await ReturnsEngine.processReturn({
          originalSaleId: original_sale_id,
          items: items || [],
          refundMethod: refund_method || 'CASH',
          refundReference: refund_reference,
          organizationId: session.organizationId,
          storeId: session.storeId,
          counterId: session.counterId,
          terminalId: session.terminalId,
          performedBy: session.userId,
          supervisorAuthId: supervisor_auth_id,
        });

        if (supervisor_auth_id) {
          await SupervisorAuthService.verifyAndConsume({
            authId: supervisor_auth_id,
            organizationId: session.organizationId,
            storeId: session.storeId,
            consumedSaleId: retResult.returnSaleId,
            allowedActionTypes: ['RETURN_OVERRIDE', 'SALE_CANCELLATION'],
          });
        }

        return retResult;
      });

      res.status(201).json({ data: result });
    } catch (err) {
      next(err);
    }
  }
);

const authorizeSchema = z.object({
  action_type: z.enum([
    'HIGH_DISCOUNT',
    'PRICE_OVERRIDE',
    'NEAR_EXPIRY_SALE',
    'RETURN_OVERRIDE',
    'SALE_CANCELLATION',
    'BATCH_OVERRIDE',
    'CREDIT_LIMIT_OVERRIDE',
  ]),
  supervisor_pin: z.string().regex(/^\d{4,12}$/, 'Supervisor PIN must be 4 to 12 digits'),
  supervisor_user_id: z.string().min(1).max(100).optional(),
  entity_type: z.string().max(64).optional(),
  entity_id: z.string().max(100).optional(),
  reason: z.string().trim().min(1).max(500).optional(),
  old_value: z.union([z.string(), z.number()]).optional(),
  new_value: z.union([z.string(), z.number()]).optional(),
});

const supervisorPinSchema = z.object({
  user_id: z.string().min(1).max(100).optional(),
  current_pin: z.string().regex(/^\d{4,12}$/).optional(),
  new_pin: z.string().regex(/^\d{4,12}$/, 'Supervisor PIN must be 4 to 12 digits'),
});

// ── 11. POST /api/pos/authorize ─────────────────────────────────────────────
posRouter.post('/authorize', requireAuth, supervisorAuthRateLimit, async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
      requestedStoreId: req.body.store_id || (req.headers['x-store-id'] as string) || null,
      requestedCounterId: req.body.counter_id || (req.headers['x-counter-id'] as string) || null,
      requestedTerminalId: req.body.terminal_id || (req.headers['x-terminal-id'] as string) || null,
    });

    const parsed = authorizeSchema.safeParse(req.body);
    if (!parsed.success) {
      const msg = parsed.error.issues[0]?.message || 'Invalid supervisor authorization payload';
      throw new AppError(403, msg, 'SUPERVISOR_AUTH_FAILED');
    }

    const {
      action_type,
      supervisor_pin,
      supervisor_user_id,
      entity_type,
      entity_id,
      reason,
      old_value,
      new_value,
    } = parsed.data;

    const authResult = await SupervisorAuthService.authorize({
      organizationId: session.organizationId,
      storeId: session.storeId,
      counterId: session.counterId,
      terminalId: session.terminalId,
      actionType: action_type,
      requestingUserId: session.userId,
      supervisorPin: supervisor_pin,
      supervisorUserId: supervisor_user_id,
      entityType: entity_type,
      entityId: entity_id,
      reason: reason || 'Operator requested override',
      oldValue: old_value !== undefined ? String(old_value) : undefined,
      newValue: new_value !== undefined ? String(new_value) : undefined,
    });

    res.json({
      data: {
        ...authResult,
        authorizationId: authResult.authorization_id,
        authorizingUserId: authResult.authorizing_user_id,
        authorizingUserName: authResult.authorizing_user_name,
      },
    });
  } catch (err) {
    next(err);
  }
});

// ── 12. POST /api/pos/supervisor-pin ────────────────────────────────────────
posRouter.post('/supervisor-pin', requireAuth, supervisorAuthRateLimit, async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
      requestedStoreId: req.body.store_id || (req.headers['x-store-id'] as string) || null,
      requestedCounterId: req.body.counter_id || (req.headers['x-counter-id'] as string) || null,
      requestedTerminalId: req.body.terminal_id || (req.headers['x-terminal-id'] as string) || null,
    });

    const parsed = supervisorPinSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, parsed.error.issues[0]?.message || 'Invalid PIN payload', 'INVALID_SUPERVISOR_PIN');
    }

    const result = await SupervisorAuthService.setSupervisorPin({
      organizationId: session.organizationId,
      targetUserId: parsed.data.user_id || req.user!.id,
      actingUserId: req.user!.id,
      actingUserRole: req.user!.role,
      currentPin: parsed.data.current_pin,
      newPin: parsed.data.new_pin,
    });

    res.json({ data: result });
  } catch (err) {
    next(err);
  }
});
