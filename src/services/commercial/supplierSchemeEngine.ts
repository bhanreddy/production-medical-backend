import { v4 as uuidv4 } from 'uuid';
import { AppError } from '../../lib/appError';
import { Money } from '../../lib/money';
import { dbMutate, dbQuery, dbQueryOne } from '../../lib/repo';
import { SupplierScheme } from '../../domain/commercialTypes';

export interface ApplySupplierSchemeParams {
  organizationId: string;
  supplierId?: string | null;
  medicineId: string;
  billedQuantity: number;
  purchasePrice: number;
  requestedDiscountPct?: number;
  asOfDate?: Date;
}

export interface SupplierSchemeResult {
  schemeApplied?: SupplierScheme | null;
  billedQuantity: number;
  freeQuantity: number;
  totalReceivedQuantity: number;
  invoicePurchaseRate: number;
  tradeDiscountPct: number;
  flatDiscountPaise: number;
  schemeCreditPaise: number;
  totalPaidAmount: number;
  totalPaidAmountPaise: number;
  effectiveUnitCost: number;
  effectiveUnitCostPaise: number;
}

export class SupplierSchemeEngine {
  /**
   * Evaluates active supplier schemes prioritizing exact supplier+medicine matches before wildcard fallbacks.
   */
  static async evaluateInwardScheme(params: ApplySupplierSchemeParams): Promise<SupplierSchemeResult> {
    const {
      organizationId,
      supplierId,
      medicineId,
      billedQuantity,
      purchasePrice,
      requestedDiscountPct = 0,
      asOfDate = new Date(),
    } = params;

    const nowIso = asOfDate.toISOString();
    let schemeRow: any = null;

    if (supplierId) {
      schemeRow = await dbQueryOne<any>(
        `SELECT * FROM supplier_schemes
         WHERE organization_id = ?
           AND (supplier_id = ? OR supplier_id IS NULL)
           AND (medicine_id = ? OR medicine_id IS NULL)
           AND status = 'ACTIVE' AND _deleted = 0
           AND (start_at IS NULL OR start_at <= ?)
           AND (end_at IS NULL OR end_at >= ?)
         ORDER BY
           CASE WHEN supplier_id = ? THEN 0 ELSE 1 END ASC,
           CASE WHEN medicine_id = ? THEN 0 ELSE 1 END ASC,
           priority DESC,
           created_at DESC
         LIMIT 1`,
        [organizationId, supplierId, medicineId, nowIso, nowIso, supplierId, medicineId],
      );
    } else {
      schemeRow = await dbQueryOne<any>(
        `SELECT * FROM supplier_schemes
         WHERE organization_id = ?
           AND supplier_id IS NULL
           AND (medicine_id = ? OR medicine_id IS NULL)
           AND status = 'ACTIVE' AND _deleted = 0
           AND (start_at IS NULL OR start_at <= ?)
           AND (end_at IS NULL OR end_at >= ?)
         ORDER BY
           CASE WHEN medicine_id = ? THEN 0 ELSE 1 END ASC,
           priority DESC,
           created_at DESC
         LIMIT 1`,
        [organizationId, medicineId, nowIso, nowIso, medicineId],
      );
    }

    let freeQuantity = 0;
    let tradeDiscountPct = requestedDiscountPct;
    let flatDiscountPaise = 0;
    let schemeCreditPaise = 0;

    if (schemeRow) {
      const minQty = Number(schemeRow.min_quantity || 1);
      if (billedQuantity >= minQty) {
        if (schemeRow.scheme_type === 'BUY_X_GET_Y_FREE') {
          const multiples = Math.floor(billedQuantity / minQty);
          freeQuantity = multiples * Number(schemeRow.free_quantity || 0);
          if (schemeRow.discount_pct != null && Number(schemeRow.discount_pct) > 0) {
            tradeDiscountPct = Math.max(tradeDiscountPct, Number(schemeRow.discount_pct));
          }
        } else if (schemeRow.scheme_type === 'TRADE_DISCOUNT_PCT') {
          tradeDiscountPct = Math.max(tradeDiscountPct, Number(schemeRow.discount_pct || 0));
        } else if (schemeRow.scheme_type === 'FLAT_DISCOUNT') {
          flatDiscountPaise = Number(schemeRow.flat_discount_paise || 0);
        } else if (schemeRow.scheme_type === 'SCHEME_CREDIT') {
          schemeCreditPaise = Number(schemeRow.scheme_credit_paise || 0);
        }
      }
    }

    const totalReceivedQuantity = billedQuantity + freeQuantity;
    const lineGross = Money.round2(billedQuantity * purchasePrice);
    const lineDiscountAmt = Money.round2((lineGross * tradeDiscountPct) / 100);
    const flatDiscountRs = Money.toRupees(flatDiscountPaise);
    const totalPaidAmount = Math.max(0, Money.round2(lineGross - lineDiscountAmt - flatDiscountRs));
    const totalPaidAmountPaise = Money.toPaise(totalPaidAmount);

    const effectiveUnitCostPaise =
      totalReceivedQuantity > 0
        ? Math.round(totalPaidAmountPaise / totalReceivedQuantity)
        : Money.toPaise(purchasePrice);
    const effectiveUnitCost = Money.toRupees(effectiveUnitCostPaise);

    return {
      schemeApplied: schemeRow || null,
      billedQuantity,
      freeQuantity,
      totalReceivedQuantity,
      invoicePurchaseRate: purchasePrice,
      tradeDiscountPct,
      flatDiscountPaise,
      schemeCreditPaise,
      totalPaidAmount,
      totalPaidAmountPaise,
      effectiveUnitCost,
      effectiveUnitCostPaise,
    };
  }

  static async listSchemes(organizationId: string): Promise<SupplierScheme[]> {
    return (await dbQuery<SupplierScheme>(
      `SELECT ss.*, sup.name AS supplier_name, med.name AS medicine_name
       FROM supplier_schemes ss
       LEFT JOIN suppliers sup ON (sup.id = ss.supplier_id OR sup._local_id = ss.supplier_id) AND sup._deleted = 0
       LEFT JOIN medicines med ON (med.id = ss.medicine_id OR med._local_id = ss.medicine_id) AND med._deleted = 0
       WHERE ss.organization_id = ? AND ss._deleted = 0
       ORDER BY ss.priority DESC, ss.created_at DESC`,
      [organizationId],
    )) as SupplierScheme[];
  }

  static async createScheme(data: Partial<SupplierScheme>): Promise<SupplierScheme> {
    const orgId = data.organization_id;
    if (!orgId) {
      throw new AppError(400, 'organization_id is required', 'ORG_REQUIRED');
    }

    if (data.supplier_id) {
      const sup = await dbQueryOne(
        `SELECT id FROM suppliers
         WHERE (id = ? OR _local_id = ?) AND _deleted = 0
           AND (organization_id = ? OR clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0))
         LIMIT 1`,
        [data.supplier_id, data.supplier_id, orgId, orgId],
      );
      if (!sup) throw new AppError(404, 'Supplier not found in organization', 'SUPPLIER_NOT_FOUND');
    }

    if (data.medicine_id) {
      const med = await dbQueryOne(
        `SELECT id FROM medicines
         WHERE (id = ? OR _local_id = ?) AND _deleted = 0
           AND (organization_id = ? OR clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0))
         LIMIT 1`,
        [data.medicine_id, data.medicine_id, orgId, orgId],
      );
      if (!med) throw new AppError(404, 'Medicine not found in organization', 'MEDICINE_NOT_FOUND');
    }

    const id = data.id || uuidv4();
    const created = await dbMutate({
      table: 'supplier_schemes',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: orgId,
        supplier_id: data.supplier_id || null,
        name: data.name,
        scheme_type: data.scheme_type || 'BUY_X_GET_Y_FREE',
        medicine_id: data.medicine_id || null,
        category_id: data.category_id || null,
        manufacturer: data.manufacturer || null,
        min_quantity: data.min_quantity ?? 1,
        free_quantity: data.free_quantity ?? 0,
        discount_pct: data.discount_pct ?? 0,
        flat_discount_paise: data.flat_discount_paise ?? 0,
        scheme_credit_paise: data.scheme_credit_paise ?? 0,
        start_at: data.start_at || null,
        end_at: data.end_at || null,
        status: data.status || 'ACTIVE',
        priority: data.priority ?? 10,
        config_json: typeof data.config_json === 'object' ? JSON.stringify(data.config_json) : data.config_json || '{}',
      },
    });
    return created as SupplierScheme;
  }
}
