import { Router, Request, Response, NextFunction } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import { enforcePlan } from '../middleware/planEnforcement';
import { AppError } from '../lib/appError';
import { businessDate } from '../lib/businessDate';
import { Money } from '../lib/money';
import { resolveCloudStoreContext } from '../services/cloudStoreContext';
import { InventoryPositionService } from '../services/inventoryPosition';
import { SupervisorAuthService } from '../services/supervisorAuth';
import { dbExecute, dbMutate, dbQuery, dbQueryOne, isPostgresActive, withDbTransaction } from '../lib/repo';

export const billsRouter = Router();

const syncedBillItemSchema = z.object({
  medicine_id: z.string().min(1).optional(),
  product_id: z.string().min(1).optional(),
  batch_id: z.string().min(1).optional().nullable(),
  quantity: z.number().int().positive().max(10000),
  discount_pct: z.number().finite().min(0).max(100).optional(),
  discount_amount: z.number().finite().min(0).optional(),
  mrp: z.number().finite().min(0).optional(),
  unit_price: z.number().finite().min(0).optional(),
  gst_rate: z.number().finite().min(0).max(100).optional(),
  total_amount: z.number().finite().min(0).optional(),
  total: z.number().finite().min(0).optional(),
}).refine((item) => Boolean(item.medicine_id || item.product_id), {
  message: 'Each item requires medicine_id or product_id',
});

const syncedBillSchema = z.object({
  id: z.string().min(1).optional(),
  client_id: z.string().min(1).optional(),
  invoice_number: z.string().trim().min(1).max(120),
  store_id: z.string().min(1).optional().nullable(),
  counter_id: z.string().min(1).optional().nullable(),
  terminal_id: z.string().min(1).optional().nullable(),
  customer_id: z.string().min(1).optional().nullable(),
  supervisor_auth_id: z.string().min(1).optional().nullable(),
  created_at: z.string().optional(),
  price_includes_tax: z.boolean().optional(),
  discount_amount: z.number().finite().min(0).optional(),
  discount: z.number().finite().min(0).optional(),
  payment_mode: z.enum(['cash', 'upi', 'card', 'credit', 'mixed']).optional(),
  payment_status: z.enum(['paid', 'partial', 'credit', 'returned', 'unpaid']).optional(),
  paid_amount: z.number().finite().min(0).optional(),
  items: z.array(syncedBillItemSchema).min(1).max(500),
}).refine((b) => Boolean((b.id || b.client_id || '').trim()), {
  message: 'client_id or id is required for idempotency',
});

const migrateBillsSchema = z.object({
  bills: z.array(z.unknown()).min(1).max(500),
});

// GET /api/bills/recent
billsRouter.get('/recent', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const clinicId = req.user?.clinic_id;
    if (!clinicId) {
      return res.status(400).json({ error: 'No clinic associated with this account.' });
    }

    const sales = await dbQuery<any>(
      `SELECT s.id, s.invoice_number, s.net_amount, s.created_at, c.name as customer_name
       FROM sales s
       LEFT JOIN customers c ON s.customer_id = c.id
       WHERE s.clinic_id = ? AND s._deleted = 0 AND (s.is_return = 0 OR s.is_return IS NULL)
       ORDER BY s.created_at DESC
       LIMIT 10`,
      [clinicId]
    );

    const formatted = sales.map((s: any) => ({
      id: s.id,
      invoice_number: s.invoice_number,
      net_amount: Number(s.net_amount),
      created_at: s.created_at,
      customers: {
        name: s.customer_name || 'Walk-in',
      },
    }));

    res.json({ data: formatted });
  } catch (err) {
    next(err);
  }
});

/**
 * Atomic FEFO/FIFO batch deduction within the caller's active database transaction.
 */
async function applyFifoDeductionAtomic(params: {
  clinicId: string;
  organizationId?: string | null;
  storeId?: string | null;
  medicineId: string;
  preferredBatchId?: string | null;
  quantityToDeduct: number;
  saleId: string;
  userId: string;
}): Promise<string | null> {
  const {
    clinicId,
    organizationId = null,
    storeId = null,
    medicineId,
    preferredBatchId = null,
    quantityToDeduct,
    saleId,
    userId,
  } = params;
  if (!Number.isFinite(quantityToDeduct) || quantityToDeduct <= 0) {
    throw new AppError(400, 'Sale item quantity must be positive');
  }

  const todayStr = businessDate(new Date(), 'Asia/Kolkata');

  let preferredRow: any = null;
  if (preferredBatchId) {
    preferredRow = await dbQueryOne<any>(
      `SELECT id, _local_id, medicine_id, quantity_remaining, mrp, expiry_date, is_disposed
       FROM medicine_batches
       WHERE clinic_id = ? AND (id = ? OR _local_id = ?) AND _deleted = 0
       LIMIT 1${isPostgresActive() ? ' FOR UPDATE' : ''}`,
      [clinicId, preferredBatchId, preferredBatchId]
    );
    if (!preferredRow || preferredRow.medicine_id !== medicineId) {
      throw new AppError(404, 'Specified batch does not belong to this medicine/clinic');
    }
    if (Number(preferredRow.is_disposed || 0) === 1 || preferredRow.is_disposed === true) {
      throw new AppError(409, 'Specified batch has been disposed');
    }
    if (preferredRow.expiry_date && String(preferredRow.expiry_date) < todayStr) {
      throw new AppError(409, 'Specified batch is expired');
    }
    if (Number(preferredRow.quantity_remaining || 0) <= 0) {
      throw new AppError(409, 'Specified batch has insufficient remaining stock');
    }
  }

  const fefoBatches = await dbQuery<any>(
    `SELECT id, _local_id, quantity_remaining, mrp
     FROM medicine_batches
     WHERE clinic_id = ? AND (medicine_id = ? OR _local_id = ?)
       AND quantity_remaining > 0
       AND (is_disposed = 0 OR is_disposed IS NULL)
       AND (expiry_date IS NULL OR expiry_date >= ?)
       AND _deleted = 0
     ORDER BY expiry_date ASC
     ${isPostgresActive() ? 'FOR UPDATE' : ''}`,
    [clinicId, medicineId, medicineId, todayStr]
  );

  const batches = preferredRow
    ? [
        preferredRow,
        ...fefoBatches.filter(
          (b: any) => b.id !== preferredRow.id && (!b._local_id || b._local_id !== preferredRow._local_id)
        ),
      ]
    : fefoBatches;

  let remainingToDeduct = quantityToDeduct;
  let primaryBatchId: string | null = null;

  for (const batch of batches) {
    if (remainingToDeduct <= 0) break;
    const available = Number(batch.quantity_remaining || 0);
    if (available <= 0) continue;

    const deductAmount = Math.min(available, remainingToDeduct);
    const newQuantity = available - deductAmount;
    const batchId = batch.id || batch._local_id;
    if (!primaryBatchId) primaryBatchId = batchId;

    const nowIso = new Date().toISOString();
    const upd = await dbExecute(
      isPostgresActive()
        ? `UPDATE medicine_batches SET quantity_remaining = quantity_remaining - ?, updated_at = ? WHERE id = ? AND clinic_id = ? AND quantity_remaining >= ?`
        : `UPDATE medicine_batches SET quantity_remaining = quantity_remaining - ?, _updated_at = ? WHERE (id = ? OR _local_id = ?) AND clinic_id = ? AND quantity_remaining >= ?`,
      isPostgresActive()
        ? [deductAmount, nowIso, batchId, clinicId, deductAmount]
        : [deductAmount, nowIso, batchId, batchId, clinicId, deductAmount]
    );
    if (upd.changes !== 1) {
      throw new AppError(409, 'Concurrent stock conflict while syncing bill');
    }

    if (storeId && organizationId) {
      const existingPosition = await dbQueryOne<{ id: string }>(
        `SELECT id FROM inventory_positions
         WHERE organization_id = ? AND location_type = 'STORE' AND store_id = ? AND batch_id = ? AND _deleted = 0
         LIMIT 1`,
        [organizationId, storeId, batchId]
      );
      if (existingPosition) {
        await InventoryPositionService.adjustStock({
          organizationId,
          medicineId,
          batchId,
          locationType: 'STORE',
          storeId,
          quantityDelta: -deductAmount,
        });
      } else {
        await InventoryPositionService.getOrCreatePosition({
          organizationId,
          medicineId,
          batchId,
          locationType: 'STORE',
          storeId,
          initialStock: newQuantity,
        });
      }
    }

    await dbMutate({
      table: 'stock_ledger',
      operation: 'INSERT',
      data: {
        id: uuidv4(),
        organization_id: organizationId,
        store_id: storeId,
        clinic_id: clinicId,
        medicine_id: medicineId,
        batch_id: batchId,
        movement_type: 'SALE',
        quantity_delta: -deductAmount,
        balance_after: newQuantity,
        reference_id: saleId,
        performed_by: userId,
      },
    });

    remainingToDeduct -= deductAmount;
  }

  if (remainingToDeduct > 0) {
    throw new AppError(409, `Insufficient non-expired stock for medicine ${medicineId}`);
  }

  return primaryBatchId;
}

async function persistSyncedBillAtomic(params: {
  clinicId: string;
  userId: string;
  payload: any;
}): Promise<{ saleId: string; alreadyExists: boolean }> {
  const { clinicId, userId, payload } = params;
  const validPayload = syncedBillSchema.parse(payload);
  const clientId = String(validPayload.id || validPayload.client_id || '').trim();

  return await withDbTransaction(async () => {
    const existingSale = await dbQueryOne<any>(
      `SELECT id FROM sales WHERE (idempotency_key = ? OR _local_id = ?) AND clinic_id = ? AND _deleted = 0 LIMIT 1`,
      [clientId, clientId, clinicId]
    );
    if (existingSale) {
      return { saleId: existingSale.id, alreadyExists: true };
    }

    const { organizationId, storeId, counterId, terminalId } = await resolveCloudStoreContext(clinicId, {
      store_id: validPayload.store_id || null,
      counter_id: validPayload.counter_id || null,
      terminal_id: validPayload.terminal_id || null,
    });

    let verifiedCustomerId: string | null = null;
    let customerCreditLimitPaise = 0;
    let customerOutstandingPaise = 0;
    if (validPayload.customer_id) {
      const cust = await dbQueryOne<any>(
        `SELECT id, credit_limit, outstanding_balance FROM customers
         WHERE (id = ? OR _local_id = ?) AND clinic_id = ? AND _deleted = 0
         LIMIT 1${isPostgresActive() ? ' FOR UPDATE' : ''}`,
        [validPayload.customer_id, validPayload.customer_id, clinicId]
      );
      if (!cust) throw new AppError(404, 'Customer does not belong to this clinic');
      verifiedCustomerId = cust.id;
      customerCreditLimitPaise = Money.toPaise(Number(cust.credit_limit || 0));
      customerOutstandingPaise = Money.toPaise(Number(cust.outstanding_balance || 0));
    }

    const priceIncludesTax = validPayload.price_includes_tax !== false;
    let subtotalPaise = 0;
    let lineDiscountSumPaise = 0;
    let lineGstSumPaise = 0;
    let lineGrandSumPaise = 0;
    let maxLineDiscPct = 0;

    const preparedItems: Array<{
      medId: string;
      preferredBatchId: string | null;
      quantity: number;
      unitPricePaise: number;
      discPct: number;
      gstRate: number;
      lineTotalPaise: number;
    }> = [];

    for (const item of validPayload.items) {
      const medRef = item.medicine_id || item.product_id!;
      const qty = Number(item.quantity);
      const med = await dbQueryOne<any>(
        `SELECT id, mrp, gst_rate FROM medicines WHERE (id = ? OR _local_id = ?) AND clinic_id = ? AND _deleted = 0 LIMIT 1`,
        [medRef, medRef, clinicId]
      );
      if (!med) {
        throw new AppError(404, `Medicine ${medRef} does not belong to this clinic`);
      }

      let batchMrp: number | null = null;
      if (item.batch_id) {
        const bRow = await dbQueryOne<{ mrp?: number }>(
          `SELECT mrp FROM medicine_batches WHERE (id = ? OR _local_id = ?) AND clinic_id = ? AND _deleted = 0 LIMIT 1`,
          [item.batch_id, item.batch_id, clinicId]
        );
        if (bRow && bRow.mrp != null) batchMrp = Number(bRow.mrp);
      }

      const authoritativePriceRs = Number(batchMrp ?? med.mrp ?? item.mrp ?? item.unit_price ?? 0);
      const unitPriceRs =
        validPayload.supervisor_auth_id && item.unit_price !== undefined
          ? Number(item.unit_price)
          : authoritativePriceRs;
      const unitPricePaise = Money.toPaise(unitPriceRs);
      const grossLinePaise = unitPricePaise * qty;

      let lineDiscPaise = 0;
      let discPct = 0;
      if (item.discount_amount !== undefined) {
        lineDiscPaise = Math.min(grossLinePaise, Money.toPaise(item.discount_amount));
        discPct = grossLinePaise > 0 ? Number(((lineDiscPaise / grossLinePaise) * 100).toFixed(4)) : 0;
      } else if (item.discount_pct !== undefined) {
        discPct = Math.min(100, Math.max(0, Number(item.discount_pct)));
        lineDiscPaise = Math.min(grossLinePaise, Math.round((grossLinePaise * discPct) / 100));
      }

      if (discPct > maxLineDiscPct) maxLineDiscPct = discPct;

      const gstRate = Number(med.gst_rate ?? item.gst_rate ?? 0);
      const taxInfo = Money.calculateLineItem({
        quantity: qty,
        unitPrice: unitPriceRs,
        discountPct: discPct,
        gstRate,
        priceIncludesTax,
      });

      const lineTotalPaise = Money.toPaise(taxInfo.total);
      subtotalPaise += grossLinePaise;
      lineDiscountSumPaise += Money.toPaise(taxInfo.discountAmount);
      lineGstSumPaise += Money.toPaise(taxInfo.gstAmount);
      lineGrandSumPaise += lineTotalPaise;

      preparedItems.push({
        medId: med.id,
        preferredBatchId: item.batch_id || null,
        quantity: qty,
        unitPricePaise,
        discPct: Number(discPct.toFixed(2)),
        gstRate,
        lineTotalPaise,
      });
    }

    const billDiscountPaise = Math.min(
      lineGrandSumPaise,
      Money.toPaise(validPayload.discount_amount ?? validPayload.discount ?? 0)
    );
    const effectiveRatio = lineGrandSumPaise > 0 ? (lineGrandSumPaise - billDiscountPaise) / lineGrandSumPaise : 1;
    const finalGrandTotalPaise = Math.max(0, lineGrandSumPaise - billDiscountPaise);
    const finalGstPaise = Math.max(0, Math.round(lineGstSumPaise * effectiveRatio));
    const totalDiscountPaise = lineDiscountSumPaise + billDiscountPaise;
    const overallDiscPct = subtotalPaise > 0 ? (totalDiscountPaise / subtotalPaise) * 100 : 0;

    const saleId = uuidv4();
    if (maxLineDiscPct > 15 || overallDiscPct > 15) {
      if (!organizationId || !storeId) {
        throw new AppError(
          403,
          'Supervisor authorization requires active organization store context for high discounts',
          'SUPERVISOR_AUTH_REQUIRED'
        );
      }
      await SupervisorAuthService.verifyAndConsume({
        authId: validPayload.supervisor_auth_id || '',
        organizationId,
        storeId,
        consumedSaleId: saleId,
        allowedActionTypes: ['HIGH_DISCOUNT', 'PRICE_OVERRIDE'],
      });
    }

    const paymentMode = validPayload.payment_mode ? String(validPayload.payment_mode).toLowerCase() : 'cash';
    const paidPaise =
      validPayload.paid_amount !== undefined
        ? Math.min(finalGrandTotalPaise, Money.toPaise(validPayload.paid_amount))
        : paymentMode === 'credit'
          ? 0
          : finalGrandTotalPaise;
    const balanceDuePaise = Math.max(0, finalGrandTotalPaise - paidPaise);

    if (balanceDuePaise > 0) {
      if (!verifiedCustomerId) {
        throw new AppError(400, 'Customer ID is required for credit or partial synced bills', 'CREDIT_CUSTOMER_REQUIRED');
      }
      if (customerCreditLimitPaise <= 0) {
        throw new AppError(403, 'Customer is not authorized for credit billing', 'CREDIT_NOT_ALLOWED');
      }
      if (customerOutstandingPaise + balanceDuePaise > customerCreditLimitPaise) {
        throw new AppError(409, 'Customer credit limit exceeded', 'CREDIT_LIMIT_EXCEEDED');
      }
    }

    const paymentStatus =
      validPayload.payment_status ||
      (balanceDuePaise === 0 ? 'paid' : paidPaise === 0 ? 'credit' : 'partial');

    const saleRecord = await dbMutate({
      table: 'sales',
      operation: 'INSERT',
      data: {
        id: saleId,
        _local_id: clientId,
        idempotency_key: clientId,
        organization_id: organizationId,
        store_id: storeId,
        counter_id: counterId,
        terminal_id: terminalId,
        clinic_id: clinicId,
        customer_id: verifiedCustomerId,
        invoice_number: validPayload.invoice_number,
        sale_date: validPayload.created_at || new Date().toISOString(),
        subtotal: Money.toRupees(subtotalPaise),
        discount: Money.toRupees(totalDiscountPaise),
        gst_amount: Money.toRupees(finalGstPaise),
        net_amount: Money.toRupees(finalGrandTotalPaise),
        grand_total: Money.toRupees(finalGrandTotalPaise),
        payment_mode: paymentMode,
        payment_status: paymentStatus,
        paid_amount: Money.toRupees(paidPaise),
        balance_due: Money.toRupees(balanceDuePaise),
        served_by: userId,
      },
    });

    const persistedSaleId = saleRecord.id || saleId;

    if (balanceDuePaise > 0 && verifiedCustomerId) {
      await dbExecute(
        `UPDATE customers
         SET outstanding_balance = COALESCE(outstanding_balance, 0) + ?
         WHERE id = ? AND clinic_id = ?`,
        [Money.toRupees(balanceDuePaise), verifiedCustomerId, clinicId]
      );
    }

    for (const item of preparedItems) {
      const deductedBatchId = await applyFifoDeductionAtomic({
        clinicId,
        organizationId,
        storeId,
        medicineId: item.medId,
        preferredBatchId: item.preferredBatchId,
        quantityToDeduct: item.quantity,
        saleId: persistedSaleId,
        userId,
      });

      const unitPriceRs = Money.toRupees(item.unitPricePaise);
      await dbMutate({
        table: 'sale_items',
        operation: 'INSERT',
        data: {
          id: uuidv4(),
          organization_id: organizationId,
          store_id: storeId,
          clinic_id: clinicId,
          sale_id: persistedSaleId,
          medicine_id: item.medId,
          batch_id: deductedBatchId,
          quantity: item.quantity,
          mrp: unitPriceRs,
          unit_price: unitPriceRs,
          discount_pct: item.discPct,
          gst_rate: item.gstRate,
          total: Money.toRupees(item.lineTotalPaise),
        },
      });
    }

    return { saleId: persistedSaleId, alreadyExists: false };
  });
}

// POST /api/bills/sync
billsRouter.post(
  '/sync',
  requireAuth,
  requireRole('PHARMACIST', 'CASHIER', 'OWNER', 'STORE_MANAGER', 'ADMIN', 'SUPER_ADMIN'),
  enforcePlan,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const clinicId = req.user?.clinic_id;
      if (!clinicId) {
        return res.status(400).json({ success: false, error: 'No clinic associated with this account.' });
      }

      const result = await persistSyncedBillAtomic({
        clinicId,
        userId: req.user!.id,
        payload: req.body,
      });

      res.json({ success: true, bill_id: result.saleId });
    } catch (err) {
      next(err);
    }
  }
);

// POST /api/bills/migrate
billsRouter.post(
  '/migrate',
  requireAuth,
  requireRole('OWNER', 'ADMIN', 'SUPER_ADMIN'),
  enforcePlan,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const clinicId = req.user?.clinic_id;
      if (!clinicId) {
        return res.status(400).json({ success: false, error: 'No clinic associated with this account.' });
      }

      const { bills } = migrateBillsSchema.parse(req.body);

      const results = [];
      for (const bill of bills) {
        const b = bill as any;
        const clientId = b?.id || b?.client_id;
        if (!clientId) continue;
        try {
          const r = await persistSyncedBillAtomic({
            clinicId,
            userId: req.user!.id,
            payload: b,
          });
          results.push({
            id: clientId,
            status: r.alreadyExists ? 'already_migrated' : 'migrated',
            server_id: r.saleId,
          });
        } catch (err: any) {
          results.push({ id: clientId, status: 'failed', error: err.message });
        }
      }

      res.json({ success: true, results });
    } catch (err) {
      next(err);
    }
  }
);

export default billsRouter;
