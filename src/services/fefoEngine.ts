import { AppError } from '../lib/appError';
import { dbQuery } from '../lib/repo';
import { businessDate } from '../lib/businessDate';

export interface BatchCandidate {
  id: string;
  _local_id: string;
  batch_number: string;
  expiry_date: string;
  quantity_remaining: number;
  mrp: number;
  purchase_price: number;
  is_disposed?: boolean | number;
}

export interface ExpirySafetyEvaluation {
  status: 'SAFE' | 'NEAR_EXPIRY_90D' | 'NEAR_EXPIRY_60D' | 'NEAR_EXPIRY_30D' | 'EXPIRED';
  severity: 'NONE' | 'INFO' | 'WARNING' | 'BLOCKING';
  daysToExpiry: number;
  message: string;
  approvalRequired: boolean;
}

export interface BatchAllocation {
  batchId: string;
  batchNumber: string;
  expiryDate: string;
  allocatedQuantity: number;
  mrp: number;
  purchasePrice: number;
  safety: ExpirySafetyEvaluation;
}

function normalizeDateStr(value: Date | string): string {
  if (value instanceof Date) {
    return value.toISOString().split('T')[0];
  }
  return String(value || '').slice(0, 10);
}

export class FEFOEngine {
  /**
   * Evaluates expiry safety for a given batch expiry date.
   */
  static evaluateExpirySafety(expiryDateInput: Date | string, asOf: Date = new Date()): ExpirySafetyEvaluation {
    const expiryDateStr = normalizeDateStr(expiryDateInput);
    const todayStr = businessDate(asOf, 'Asia/Kolkata');
    const todayMs = Date.parse(`${todayStr}T00:00:00Z`);
    const expiryMs = Date.parse(`${expiryDateStr}T00:00:00Z`);
    const daysToExpiry = Math.ceil((expiryMs - todayMs) / (1000 * 60 * 60 * 24));

    if (daysToExpiry < 0) {
      return {
        status: 'EXPIRED',
        severity: 'BLOCKING',
        daysToExpiry,
        message: `Batch is expired (${expiryDateStr}). Sale is strictly prohibited.`,
        approvalRequired: true,
      };
    }

    if (daysToExpiry <= 30) {
      return {
        status: 'NEAR_EXPIRY_30D',
        severity: 'WARNING',
        daysToExpiry,
        message: `Critical near-expiry: Expires in ${daysToExpiry} days (${expiryDateStr}). Pharmacist approval advised.`,
        approvalRequired: true,
      };
    }

    if (daysToExpiry <= 60) {
      return {
        status: 'NEAR_EXPIRY_60D',
        severity: 'WARNING',
        daysToExpiry,
        message: `Near-expiry: Expires in ${daysToExpiry} days (${expiryDateStr}).`,
        approvalRequired: false,
      };
    }

    if (daysToExpiry <= 90) {
      return {
        status: 'NEAR_EXPIRY_90D',
        severity: 'INFO',
        daysToExpiry,
        message: `Short shelf-life: Expires in ${daysToExpiry} days (${expiryDateStr}).`,
        approvalRequired: false,
      };
    }

    return {
      status: 'SAFE',
      severity: 'NONE',
      daysToExpiry,
      message: 'Batch is within safe shelf-life window.',
      approvalRequired: false,
    };
  }

  /**
   * Plans FEFO allocations across sellable non-reserved batches for a medicine in this organization/store.
   */
  static async planAllocations(params: {
    medicineId: string;
    storeId: string;
    organizationId: string;
    requestedQuantity: number;
    manualBatchId?: string | null;
    asOf?: Date;
  }): Promise<{
    allocations: BatchAllocation[];
    totalAllocated: number;
    recommendedBatchId: string | null;
    hasNearExpiryWarning: boolean;
    hasBlockingExpired: boolean;
  }> {
    const {
      medicineId,
      storeId,
      organizationId,
      requestedQuantity,
      manualBatchId = null,
      asOf = new Date(),
    } = params;

    if (requestedQuantity <= 0) {
      throw new AppError(400, 'Requested quantity must be greater than 0', 'INVALID_QUANTITY');
    }

    const todayStr = businessDate(asOf, 'Asia/Kolkata');

    // Enforce tenant isolation even when batch store_id is legacy NULL
    const rawBatches = await dbQuery<any>(
      `SELECT mb.*,
              ip.id AS pos_id,
              ip.quantity_on_hand AS pos_on_hand,
              ip.quantity_available AS pos_available,
              COALESCE(ip.quantity_quarantined, 0) AS pos_quarantined,
              COALESCE(ip.quantity_damaged, 0) AS pos_damaged,
              COALESCE(ip.quantity_recalled, 0) AS pos_recalled,
              COALESCE(ip.quantity_stocktake_locked, 0) AS pos_locked
       FROM medicine_batches mb
       LEFT JOIN inventory_positions ip
         ON ip.batch_id = mb.id
        AND ip.organization_id = ?
        AND ip.location_type = 'STORE'
        AND ip.store_id = ?
        AND ip._deleted = 0
       WHERE mb.medicine_id = ?
         AND (
           mb.organization_id = ?
           OR (mb.organization_id IS NULL AND mb.clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0))
         )
         AND (mb.store_id = ? OR mb.store_id IS NULL)
         AND mb.quantity_remaining > 0
         AND (mb.is_disposed = 0 OR mb.is_disposed IS NULL)
         AND mb._deleted = 0
       ORDER BY mb.expiry_date ASC`,
      [organizationId, storeId, medicineId, organizationId, organizationId, storeId],
    );

    const activeRecalls = await dbQuery<any>(
      `SELECT batch_id, batch_number, recall_type FROM product_recalls
       WHERE organization_id = ? AND status = 'ACTIVE' AND product_id = ? AND _deleted = 0`,
      [organizationId, medicineId],
    );
    const recalledBatchIds = new Set(activeRecalls.map((r) => r.batch_id).filter(Boolean));
    const recalledBatchNumbers = new Set(
      activeRecalls.map((r) => r.batch_number).filter((n): n is string => Boolean(n)),
    );
    const isAllRecalled = activeRecalls.some(
      (r) => !r.batch_id && !r.batch_number && r.recall_type !== 'BATCH',
    );

    const batches = rawBatches
      .map((b) => {
        const legacyRem = Number(b.quantity_remaining || 0);
        const posAvail = b.pos_id != null ? Number(b.pos_available ?? 0) : legacyRem;
        const sellable = Math.max(0, Math.min(legacyRem, posAvail));
        return {
          ...b,
          expiry_date_str: normalizeDateStr(b.expiry_date),
          sellable_qty: sellable,
        };
      })
      .filter((b) => {
        if (b.sellable_qty <= 0) return false;
        if (
          isAllRecalled ||
          recalledBatchIds.has(b.id) ||
          (b.batch_number && recalledBatchNumbers.has(b.batch_number)) ||
          Boolean(b.is_recalled) ||
          Number(b.pos_recalled || 0) > 0
        ) {
          return false;
        }
        return true;
      });

    if (batches.length === 0) {
      throw new AppError(409, 'No active sellable batches available for medicine in this store', 'NO_STOCK_AVAILABLE');
    }

    const validNonExpired = batches.filter((b) => b.expiry_date_str >= todayStr);
    const recommendedBatchId = validNonExpired.length > 0 ? (validNonExpired[0].id || validNonExpired[0]._local_id) : null;

    const allocations: BatchAllocation[] = [];
    let remainingToAllocate = requestedQuantity;
    let hasNearExpiryWarning = false;
    let hasBlockingExpired = false;

    if (manualBatchId) {
      const targetBatch = batches.find((b) => b.id === manualBatchId || b._local_id === manualBatchId);
      if (!targetBatch) {
        throw new AppError(404, `Selected batch ${manualBatchId} not found or out of stock`, 'BATCH_NOT_FOUND');
      }

      const safety = this.evaluateExpirySafety(targetBatch.expiry_date_str, asOf);
      if (safety.severity === 'BLOCKING') {
        throw new AppError(400, `Cannot select expired batch (${targetBatch.expiry_date_str})`, 'EXPIRED_BATCH_BLOCKED');
      }

      const available = targetBatch.sellable_qty;
      if (available < requestedQuantity) {
        throw new AppError(
          409,
          `Selected batch ${targetBatch.batch_number} has only ${available} units available (requested ${requestedQuantity})`,
          'INSUFFICIENT_BATCH_STOCK',
        );
      }

      allocations.push({
        batchId: targetBatch.id || targetBatch._local_id,
        batchNumber: targetBatch.batch_number,
        expiryDate: targetBatch.expiry_date_str,
        allocatedQuantity: requestedQuantity,
        mrp: Number(targetBatch.mrp || 0),
        purchasePrice: Number(targetBatch.purchase_price || 0),
        safety,
      });

      if (safety.severity === 'WARNING') hasNearExpiryWarning = true;
    } else {
      for (const batch of validNonExpired) {
        if (remainingToAllocate <= 0) break;

        const available = batch.sellable_qty;
        const take = Math.min(remainingToAllocate, available);
        const safety = this.evaluateExpirySafety(batch.expiry_date_str, asOf);

        allocations.push({
          batchId: batch.id || batch._local_id,
          batchNumber: batch.batch_number,
          expiryDate: batch.expiry_date_str,
          allocatedQuantity: take,
          mrp: Number(batch.mrp || 0),
          purchasePrice: Number(batch.purchase_price || 0),
          safety,
        });

        if (safety.severity === 'WARNING') hasNearExpiryWarning = true;
        if (safety.severity === 'BLOCKING') hasBlockingExpired = true;

        remainingToAllocate -= take;
      }

      if (remainingToAllocate > 0) {
        const totalAvailable = validNonExpired.reduce((sum, b) => sum + b.sellable_qty, 0);
        throw new AppError(
          409,
          `Insufficient non-expired stock. Requested: ${requestedQuantity}, Total available: ${totalAvailable}`,
          'INSUFFICIENT_STOCK',
        );
      }
    }

    return {
      allocations,
      totalAllocated: requestedQuantity,
      recommendedBatchId,
      hasNearExpiryWarning,
      hasBlockingExpired,
    };
  }
}
