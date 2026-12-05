import { Money } from '../../lib/money';
import { MarginGuardResult } from '../../domain/commercialTypes';
import { dbQueryOne } from '../../lib/repo';

export interface EvaluateMarginParams {
  organizationId: string;
  storeId?: string | null;
  medicineId: string;
  batchId?: string | null;
  sellingPricePaise: number;
  mrpPaise: number;
  discountPct?: number;
  conversionFactor?: number;
}

export class MarginGuard {
  private static readonly MARGIN_HEALTHY_PCT = 15.0;
  private static readonly MARGIN_WARNING_PCT = 10.0;
  private static readonly MARGIN_SUPERVISOR_PCT = 5.0;
  private static readonly MAX_UNSUPERVISED_DISCOUNT_PCT = 15.0;

  /**
   * Evaluates gross margin and MRP protection rules for a line item within tenant scope.
   */
  static async evaluate(params: EvaluateMarginParams): Promise<MarginGuardResult> {
    const {
      organizationId,
      storeId,
      medicineId,
      batchId,
      sellingPricePaise,
      mrpPaise,
      discountPct = 0,
      conversionFactor = 1.0,
    } = params;

    // 1. MRP Violation Guardrail
    if (sellingPricePaise > mrpPaise) {
      const msg = `Selling price (₹${Money.toRupees(sellingPricePaise)}) exceeds statutory MRP (₹${Money.toRupees(mrpPaise)})`;
      return {
        costPaise: 0,
        costSource: 'DEFAULT_COST',
        sellingPricePaise,
        grossMarginPaise: 0,
        grossMarginPct: 0,
        status: 'BLOCKED',
        warningMessage: msg,
        requiresSupervisorApproval: true,
        approvalReason: msg,
      };
    }

    // 2. Fetch Effective Batch Acquisition Cost strictly within tenant scope
    let costPaise = 0;
    let costSource: MarginGuardResult['costSource'] = 'DEFAULT_COST';

    const orgScope = `(mb.organization_id = ? OR (mb.organization_id IS NULL AND mb.clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0)))`;

    let batchRow: any = null;
    if (batchId) {
      batchRow = await dbQueryOne<any>(
        `SELECT mb.* FROM medicine_batches mb
         WHERE (mb.id = ? OR mb._local_id = ?) AND mb._deleted = 0 AND ${orgScope}
         LIMIT 1`,
        [batchId, batchId, organizationId, organizationId],
      );
    } else {
      batchRow = await dbQueryOne<any>(
        `SELECT mb.* FROM medicine_batches mb
         WHERE mb.medicine_id = ?
           ${storeId ? 'AND (mb.store_id = ? OR mb.store_id IS NULL)' : ''}
           AND ${orgScope}
           AND mb.quantity_remaining > 0
           AND mb._deleted = 0
         ORDER BY mb.expiry_date ASC LIMIT 1`,
        storeId ? [medicineId, storeId, organizationId, organizationId] : [medicineId, organizationId, organizationId],
      );
    }

    if (batchRow) {
      if (batchRow.cost_price_paise != null && Number(batchRow.cost_price_paise) > 0) {
        costPaise = Math.round(Number(batchRow.cost_price_paise) * conversionFactor);
        costSource = 'SUPPLIER_SCHEME_EFFECTIVE_COST';
      } else if (batchRow.purchase_price != null && Number(batchRow.purchase_price) > 0) {
        costPaise = Money.toPaise(Number(batchRow.purchase_price) * conversionFactor);
        costSource = 'BATCH_COST';
      } else if (mrpPaise > 0) {
        // Zero/missing purchase cost must NOT fabricate a 100% gross margin
        costPaise = Math.round(mrpPaise * 0.7);
        costSource = 'DEFAULT_COST';
      }
    } else if (mrpPaise > 0) {
      costPaise = Math.round(mrpPaise * 0.7);
      costSource = 'DEFAULT_COST';
    }

    // 3. Compute Gross Margin
    const grossMarginPaise = sellingPricePaise - costPaise;
    const grossMarginPct =
      sellingPricePaise > 0 ? Money.round2((grossMarginPaise / sellingPricePaise) * 100) : 0;

    let status: MarginGuardResult['status'] = 'ALLOWED';
    let warningMessage: string | undefined;
    let requiresSupervisorApproval = false;
    let approvalReason: string | undefined;

    if (discountPct > this.MAX_UNSUPERVISED_DISCOUNT_PCT) {
      requiresSupervisorApproval = true;
      approvalReason = `Discount of ${discountPct}% exceeds standard authorization threshold (${this.MAX_UNSUPERVISED_DISCOUNT_PCT}%)`;
    }

    if (grossMarginPct < 0) {
      status = 'MANAGER_APPROVAL_REQUIRED';
      requiresSupervisorApproval = true;
      approvalReason = `Negative gross margin (${grossMarginPct}%). Selling below cost price (₹${Money.toRupees(costPaise)})`;
      warningMessage = approvalReason;
    } else if (grossMarginPct < this.MARGIN_SUPERVISOR_PCT) {
      status = 'SUPERVISOR_APPROVAL_REQUIRED';
      requiresSupervisorApproval = true;
      approvalReason = `Gross margin (${grossMarginPct}%) is below minimum threshold (${this.MARGIN_SUPERVISOR_PCT}%)`;
      warningMessage = approvalReason;
    } else if (grossMarginPct < this.MARGIN_WARNING_PCT) {
      status = 'SUPERVISOR_APPROVAL_REQUIRED';
      requiresSupervisorApproval = true;
      approvalReason = `Low gross margin (${grossMarginPct}%). Requires supervisor approval`;
      warningMessage = approvalReason;
    } else if (grossMarginPct < this.MARGIN_HEALTHY_PCT) {
      status = 'WARNING';
      warningMessage = `Moderate gross margin: ${grossMarginPct}% (Warning)`;
    }

    return {
      costPaise,
      costSource,
      sellingPricePaise,
      grossMarginPaise,
      grossMarginPct,
      status,
      warningMessage,
      requiresSupervisorApproval,
      approvalReason,
    };
  }
}
