import { Money } from '../lib/money';
import { dbQueryOne } from '../lib/repo';
import { PriceBookService } from './commercial/priceBookService';
import { MarginGuard } from './commercial/marginGuard';

export interface PriceResolveContext {
  organizationId: string;
  storeId?: string | null;
  regionId?: string | null;
  medicineId: string;
  batchId?: string | null;
  customerId?: string | null;
  quantity: number;
  unitType?: string;
  conversionFactor?: number;
  requestedDiscountPct?: number;
  isInterstate?: boolean;
  manualUnitPrice?: number;
}

export interface ResolvedPriceSnapshot {
  mrp: number;
  mrpPaise: number;
  unitSellingPrice: number;
  unitSellingPricePaise: number;
  minAllowedPrice: number;
  minAllowedPricePaise: number;
  discountPct: number;
  discountAmountPaise: number;
  effectiveUnitPrice: number;
  effectiveUnitPricePaise: number;
  taxableAmountPaise: number;
  gstRate: number;
  taxAmountPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  lineTotalPaise: number;
  lineTotal: number;
  priceSource?: string;
  priceSourceName?: string;
  requiresSupervisorApproval: boolean;
  approvalReason?: string;
}

export class PricingService {
  private static readonly MAX_UNSUPERVISED_DISCOUNT_PCT = 15.0;

  /**
   * Resolves price snapshot for a given product and line quantity using the Commercial Engine hierarchy.
   */
  static async resolvePrice(context: PriceResolveContext): Promise<ResolvedPriceSnapshot> {
    const {
      organizationId,
      storeId,
      regionId,
      medicineId,
      batchId,
      customerId,
      quantity,
      conversionFactor = 1.0,
      unitType = 'STRIP',
      requestedDiscountPct = 0,
      isInterstate = false,
      manualUnitPrice,
    } = context;

    const hierarchy = await PriceBookService.resolveHierarchy({
      organizationId,
      storeId,
      regionId,
      customerId,
      medicineId,
      batchId,
      unitType,
      conversionFactor,
    });

    const medRow = await dbQueryOne<{ gst_rate?: number }>(
      `SELECT gst_rate FROM medicines
       WHERE (id = ? OR _local_id = ?) AND _deleted = 0
         AND (organization_id = ? OR clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0))
       LIMIT 1`,
      [medicineId, medicineId, organizationId, organizationId],
    );
    const gstRate = Number(medRow?.gst_rate ?? 12);

    const effectiveBasePricePaise =
      manualUnitPrice != null
        ? Money.toPaise(manualUnitPrice * conversionFactor)
        : hierarchy.basePricePaise;

    const mrpPaise = hierarchy.mrpPaise;
    const mrp = Money.toRupees(mrpPaise);
    const unitSellingPrice = Money.toRupees(effectiveBasePricePaise);
    const unitSellingPricePaise = effectiveBasePricePaise;

    const discountPct = Math.max(0, Math.min(100, requestedDiscountPct));
    const effectiveUnitPrice = Money.round2(unitSellingPrice * (1 - discountPct / 100));
    const effectiveUnitPricePaise = Money.toPaise(effectiveUnitPrice);

    const marginEval = await MarginGuard.evaluate({
      organizationId,
      storeId,
      medicineId,
      batchId,
      sellingPricePaise: effectiveUnitPricePaise,
      mrpPaise,
      discountPct,
      conversionFactor,
    });

    const requiresSupervisorApproval =
      marginEval.requiresSupervisorApproval || discountPct > this.MAX_UNSUPERVISED_DISCOUNT_PCT;
    const approvalReason =
      marginEval.approvalReason ||
      (discountPct > this.MAX_UNSUPERVISED_DISCOUNT_PCT
        ? `Discount of ${discountPct}% exceeds standard authorization threshold (${this.MAX_UNSUPERVISED_DISCOUNT_PCT}%)`
        : undefined);

    const lineCalc = Money.calculateLineItem({
      quantity,
      unitPrice: unitSellingPrice,
      discountPct,
      gstRate,
      isInterstate,
    });

    return {
      mrp,
      mrpPaise,
      unitSellingPrice,
      unitSellingPricePaise,
      minAllowedPrice: Money.toRupees(hierarchy.minAllowedPricePaise),
      minAllowedPricePaise: hierarchy.minAllowedPricePaise,
      discountPct,
      discountAmountPaise: Money.toPaise(lineCalc.discountAmount),
      effectiveUnitPrice,
      effectiveUnitPricePaise,
      taxableAmountPaise: Money.toPaise(lineCalc.taxableAmount),
      gstRate,
      taxAmountPaise: Money.toPaise(lineCalc.gstAmount),
      cgstPaise: Money.toPaise(lineCalc.cgst),
      sgstPaise: Money.toPaise(lineCalc.sgst),
      igstPaise: Money.toPaise(lineCalc.igst),
      lineTotalPaise: Money.toPaise(lineCalc.total),
      lineTotal: lineCalc.total,
      priceSource: hierarchy.source,
      priceSourceName: hierarchy.sourceName,
      requiresSupervisorApproval,
      approvalReason,
    };
  }
}
