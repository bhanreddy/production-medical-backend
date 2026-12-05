// threeWayMatchingService.ts — Enterprise Three-Way Matching (PO vs GRN vs Invoice) & Variance Engine
import { dbMutate, dbQuery, dbQueryOne, isPostgresActive, withDbTransaction } from '../../lib/repo';
import { v4 as uuidv4 } from 'uuid';
import {
  ThreeWayMatchStatus,
  PurchaseMatchResult,
} from '../../domain/procurementTypes';
import { ProcurementPolicyService } from './procurementPolicyService';
import { AppError } from '../../lib/appError';

export interface EvaluateMatchParams {
  organizationId: string;
  invoiceId: string;
  poId?: string | null;
  grnId?: string | null;
  invoiceLines: Array<{
    id?: string;
    poItemId?: string | null;
    grnItemId?: string | null;
    medicineId: string;
    quantity: number;
    freeQuantity?: number;
    purchaseRatePaise: number;
    discountPct?: number;
    gstRate?: number;
    totalPaise: number;
  }>;
}

export class ThreeWayMatchingService {
  /**
   * Evaluates Three-Way Match between PO, GRN, and Supplier Invoice
   */
  static async evaluateThreeWayMatch(params: EvaluateMatchParams): Promise<PurchaseMatchResult> {
    const { organizationId, invoiceId, poId, grnId, invoiceLines } = params;
    const policy = await ProcurementPolicyService.getPolicy(organizationId);

    // Fetch PO items if poId exists (tenant scoped) — separate maps prevent ID vs medicine_id collision
    const poItemsById = new Map<string, any>();
    const poItemsByMed = new Map<string, any>();
    if (poId) {
      const poItems = await dbQuery<any>(
        'SELECT * FROM purchase_order_items WHERE po_id = ? AND organization_id = ? AND _deleted = 0',
        [poId, organizationId]
      );
      for (const p of poItems) {
        poItemsById.set(p.id, p);
        if (!poItemsByMed.has(p.medicine_id)) poItemsByMed.set(p.medicine_id, p);
      }
    }

    // Fetch GRN items if grnId exists (tenant scoped)
    const grnItemsById = new Map<string, any>();
    const grnItemsByMed = new Map<string, any>();
    if (grnId) {
      const grnItems = await dbQuery<any>(
        'SELECT * FROM goods_receipt_items WHERE grn_id = ? AND organization_id = ? AND _deleted = 0',
        [grnId, organizationId]
      );
      for (const g of grnItems) {
        grnItemsById.set(g.id, g);
        if (!grnItemsByMed.has(g.medicine_id)) grnItemsByMed.set(g.medicine_id, g);
      }
    }

    // Cumulative prior invoiced quantity against this PO (prevents split-invoice quantity bypass)
    const priorInvoicedByPoItem = new Map<string, number>();
    const priorInvoicedByMed = new Map<string, number>();
    if (poId) {
      const priorLines = await dbQuery<any>(
        `SELECT pii.po_item_id, pii.medicine_id, pii.quantity, pii.free_quantity
         FROM purchase_invoice_items pii
         JOIN purchase_invoices pi ON (pi.id = pii.invoice_id OR pi._local_id = pii.invoice_id)
         WHERE pi.organization_id = ? AND pi.po_id = ? AND pi.id != ? AND pi.status != 'CANCELLED'
           AND pi._deleted = 0 AND pii._deleted = 0`,
        [organizationId, poId, invoiceId]
      );
      for (const pl of priorLines) {
        const qty = Number(pl.quantity || 0) + Number(pl.free_quantity || 0);
        if (pl.po_item_id) {
          priorInvoicedByPoItem.set(pl.po_item_id, (priorInvoicedByPoItem.get(pl.po_item_id) || 0) + qty);
        }
        priorInvoicedByMed.set(pl.medicine_id, (priorInvoicedByMed.get(pl.medicine_id) || 0) + qty);
      }
    }

    let overallStatus: ThreeWayMatchStatus = 'MATCHED';
    const overallFlags = new Set<ThreeWayMatchStatus>();
    let totalQuantityVariance = 0;
    let totalPriceVariancePaise = 0;
    let maxPriceVariancePct = 0;
    let totalTaxVariancePaise = 0;
    let schemeVarianceSummary: string | null = null;
    let toleranceApplied = false;
    let isException = false;

    const lineDetails: any[] = [];
    const statusPriority: ThreeWayMatchStatus[] = [
      'UNORDERED_ITEM',
      'MISSING_GRN',
      'QUANTITY_VARIANCE',
      'PRICE_VARIANCE',
      'TAX_VARIANCE',
      'SCHEME_VARIANCE',
    ];

    for (const invLine of invoiceLines) {
      const poItem = invLine.poItemId ? poItemsById.get(invLine.poItemId) : poItemsByMed.get(invLine.medicineId);
      const grnItem = invLine.grnItemId ? grnItemsById.get(invLine.grnItemId) : grnItemsByMed.get(invLine.medicineId);

      const varianceFlags = new Set<ThreeWayMatchStatus>();
      const lineVarianceNotes: string[] = [];

      // 1. Unordered item check
      if (poId && !poItem) {
        varianceFlags.add('UNORDERED_ITEM');
        lineVarianceNotes.push('Item not found on Purchase Order');
      }

      // 2. Missing GRN check
      if (grnId && !grnItem) {
        varianceFlags.add('MISSING_GRN');
        lineVarianceNotes.push('Item not found on Goods Receipt Note');
      }

      // 3. Price variance check (Invoice Rate vs PO Rate)
      if (poItem) {
        const poRatePaise = Number(poItem.purchase_rate_paise || 0);
        const invRatePaise = invLine.purchaseRatePaise;
        const priceDiffPaise = invRatePaise - poRatePaise;

        if (priceDiffPaise !== 0 && poRatePaise > 0) {
          const priceDiffPct = (priceDiffPaise / poRatePaise) * 100;
          totalPriceVariancePaise += priceDiffPaise * invLine.quantity;
          maxPriceVariancePct = Math.max(maxPriceVariancePct, Math.abs(priceDiffPct));

          if (Math.abs(priceDiffPct) > policy.priceVarianceTolerancePct) {
            varianceFlags.add('PRICE_VARIANCE');
            lineVarianceNotes.push(`Price variance of ${priceDiffPct.toFixed(2)}% (Invoice: ₹${(invRatePaise / 100).toFixed(2)}, PO: ₹${(poRatePaise / 100).toFixed(2)})`);
          } else {
            toleranceApplied = true;
            lineVarianceNotes.push(`Price variance of ${priceDiffPct.toFixed(2)}% accepted within ${policy.priceVarianceTolerancePct}% tolerance`);
          }
        }
      }

      // 4. Quantity variance check (Cumulative Invoiced Quantity vs GRN Accepted Quantity)
      if (grnItem) {
        const grnAcceptedQty = Number(grnItem.accepted_quantity || 0);
        const priorQty = invLine.poItemId
          ? (priorInvoicedByPoItem.get(invLine.poItemId) || 0)
          : (priorInvoicedByMed.get(invLine.medicineId) || 0);
        const invQty = invLine.quantity + (invLine.freeQuantity || 0) + priorQty;
        const qtyDiff = invQty - grnAcceptedQty;

        if (qtyDiff !== 0) {
          totalQuantityVariance += qtyDiff;
          if (grnAcceptedQty <= 0 && invQty > 0) {
            varianceFlags.add('QUANTITY_VARIANCE');
            lineVarianceNotes.push(`Quantity variance: Cumulative invoiced ${invQty} vs GRN Accepted 0`);
          } else {
            const qtyDiffPct = (Math.abs(qtyDiff) / Math.max(1, grnAcceptedQty)) * 100;
            if (qtyDiffPct > policy.quantityVarianceTolerancePct) {
              varianceFlags.add('QUANTITY_VARIANCE');
              lineVarianceNotes.push(`Quantity variance: Cumulative invoiced ${invQty} vs GRN Accepted ${grnAcceptedQty} (${qtyDiffPct.toFixed(2)}%)`);
            } else {
              toleranceApplied = true;
              lineVarianceNotes.push(`Quantity variance of ${qtyDiffPct.toFixed(2)}% accepted within ${policy.quantityVarianceTolerancePct}% tolerance`);
            }
          }
        }
      }

      // 5. Tax variance check (rate delta + computed tax variance in paise)
      if (poItem && invLine.gstRate !== undefined) {
        const poGst = Number(poItem.gst_rate ?? 12.0);
        const discPct = Number(invLine.discountPct || 0);
        const lineTaxablePaise = Math.round(invLine.purchaseRatePaise * invLine.quantity * (1 - discPct / 100));
        const invTaxPaise = Math.round((lineTaxablePaise * invLine.gstRate) / 100);
        const expectedTaxPaise = Math.round((lineTaxablePaise * poGst) / 100);
        totalTaxVariancePaise += invTaxPaise - expectedTaxPaise;
        if (policy.taxVarianceExact && invLine.gstRate !== poGst) {
          varianceFlags.add('TAX_VARIANCE');
          lineVarianceNotes.push(`GST Rate variance: Invoiced ${invLine.gstRate}% vs PO ${poGst}%`);
        }
      }

      // 6. Free quantity & Scheme variance check
      if (poItem) {
        const expectedFree = Number(poItem.free_quantity_expected || 0);
        const actualFree = Number(invLine.freeQuantity || (grnItem ? grnItem.free_quantity : 0));
        if (expectedFree > 0 && actualFree < expectedFree) {
          varianceFlags.add('SCHEME_VARIANCE');
          schemeVarianceSummary = `Expected ${expectedFree} free units, received ${actualFree} free units`;
          lineVarianceNotes.push(schemeVarianceSummary);
        }
      }

      const lineMatchStatus: ThreeWayMatchStatus =
        statusPriority.find((s) => varianceFlags.has(s)) || 'MATCHED';
      for (const f of varianceFlags) overallFlags.add(f);

      if (lineMatchStatus !== 'MATCHED') {
        isException = true;
      }

      lineDetails.push({
        medicineId: invLine.medicineId,
        matchStatus: lineMatchStatus,
        varianceFlags: Array.from(varianceFlags),
        notes: lineVarianceNotes.join('; '),
        invoiceQty: invLine.quantity,
        grnAcceptedQty: grnItem ? Number(grnItem.accepted_quantity || 0) : null,
        invoiceRatePaise: invLine.purchaseRatePaise,
        poRatePaise: poItem ? Number(poItem.purchase_rate_paise || 0) : null,
      });
    }

    overallStatus = statusPriority.find((s) => overallFlags.has(s)) || 'MATCHED';

    const matchResultId = uuidv4();
    const matchRecord = await dbMutate({
      table: 'purchase_match_results',
      operation: 'INSERT',
      data: {
        id: matchResultId,
        _local_id: matchResultId,
        invoice_id: invoiceId,
        po_id: poId || null,
        grn_id: grnId || null,
        match_status: overallStatus,
        price_variance_paise: totalPriceVariancePaise,
        price_variance_pct: maxPriceVariancePct,
        quantity_variance: totalQuantityVariance,
        tax_variance_paise: totalTaxVariancePaise,
        scheme_variance_summary: schemeVarianceSummary,
        tolerance_applied: toleranceApplied ? 1 : 0,
        is_exception: isException ? 1 : 0,
        match_details_json: JSON.stringify(lineDetails),
      },
    });

    return matchRecord as any;
  }

  /**
   * Approve a match variance exception with supervisor authorization
   */
  static async approveMatchException(params: {
    matchResultId: string;
    organizationId: string;
    approvedBy: string;
    userRole: string;
    reason: string;
  }): Promise<PurchaseMatchResult> {
    const { matchResultId, organizationId, approvedBy, userRole, reason } = params;

    return withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const matchRow = await dbQueryOne<any>(
        `SELECT pmr.* FROM purchase_match_results pmr
         JOIN purchase_invoices pinv ON (pinv.id = pmr.invoice_id OR pinv._local_id = pmr.invoice_id)
         WHERE (pmr.id = ? OR pmr._local_id = ?) AND pinv.organization_id = ?${lockSuffix}`,
        [matchResultId, matchResultId, organizationId]
      );
      if (!matchRow) throw new AppError(404, 'Match result not found');

      if (!reason || !reason.trim()) {
        throw new AppError(400, 'Approval reason is required for match variance exception');
      }

      const roleWeight: Record<string, number> = {
        CASHIER: 1,
        PHARMACIST: 2,
        STORE_MANAGER: 3,
        REGIONAL_MANAGER: 4,
        HQ_PROCUREMENT: 5,
        ADMIN: 10,
        OWNER: 10,
        SUPER_ADMIN: 10,
      };
      if ((roleWeight[userRole.toUpperCase()] || 1) < 3) {
        throw new AppError(403, 'Unauthorized: Variance approval requires Store Manager or above');
      }

      const nowIso = new Date().toISOString();
      const updated = await dbMutate({
        table: 'purchase_match_results',
        operation: 'UPDATE',
        data: {
          _local_id: matchRow._local_id || matchRow.id,
          is_exception: 0,
          match_status: 'MATCHED',
          exception_approved_by: approvedBy,
          exception_approved_at: nowIso,
          exception_reason: reason,
        },
      });

      // Also update invoice match status
      await dbMutate({
        table: 'purchase_invoices',
        operation: 'UPDATE',
        data: {
          _local_id: matchRow.invoice_id,
          match_status: 'MATCHED',
        },
        whereScope: { organization_id: organizationId },
      });

      return updated as any;
    });
  }
}
