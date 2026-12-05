// supplierCatalogService.ts — Supplier Catalog, Rate History, Quotations & Comparison Engine
import { dbExecute, dbMutate, dbQuery, dbQueryOne, withDbTransaction } from '../../lib/repo';
import { Money } from '../../lib/money';
import { v4 as uuidv4 } from 'uuid';
import {
  SupplierProduct,
  SupplierPriceHistoryEntry,
  SupplierComparisonItem,
} from '../../domain/procurementTypes';
import { SupplierSchemeEngine } from '../commercial/supplierSchemeEngine';

export class SupplierCatalogService {
  /**
   * Upsert supplier-product catalog entry
   */
  static async upsertSupplierProduct(data: {
    organizationId: string;
    supplierId: string;
    medicineId: string;
    supplierSku?: string | null;
    purchaseUnit?: string;
    packSize?: string | null;
    conversionFactor?: number;
    moq?: number;
    standardRatePaise: number;
    lastPurchaseRatePaise?: number;
    leadTimeDays?: number;
    isPreferred?: boolean;
    isActive?: boolean;
  }): Promise<SupplierProduct> {
    const {
      organizationId,
      supplierId,
      medicineId,
      supplierSku = null,
      purchaseUnit = 'strip',
      packSize = null,
      conversionFactor = 1.0,
      moq = 1.0,
      standardRatePaise,
      lastPurchaseRatePaise = 0,
      leadTimeDays = 2,
      isPreferred = false,
      isActive = true,
    } = data;

    return withDbTransaction(async () => {
      const existing = await dbQueryOne<any>(
        `SELECT * FROM supplier_products
         WHERE organization_id = ?
           AND supplier_id = ?
           AND medicine_id = ?
           AND _deleted = 0 LIMIT 1`,
        [organizationId, supplierId, medicineId]
      );

      const id = existing?.id || uuidv4();
      const localId = existing?._local_id || id;

      if (isPreferred) {
        await dbExecute(
          `UPDATE supplier_products SET is_preferred = 0
           WHERE organization_id = ? AND medicine_id = ?`,
          [organizationId, medicineId]
        );
      }

      const record = await dbMutate({
        table: 'supplier_products',
        operation: existing ? 'UPDATE' : 'INSERT',
        data: {
          id,
          _local_id: localId,
          organization_id: organizationId,
          supplier_id: supplierId,
          medicine_id: medicineId,
          supplier_sku: supplierSku,
          purchase_unit: purchaseUnit,
          pack_size: packSize,
          conversion_factor: conversionFactor,
          moq,
          standard_rate_paise: standardRatePaise,
          last_purchase_rate_paise: lastPurchaseRatePaise || existing?.last_purchase_rate_paise || standardRatePaise,
          lead_time_days: leadTimeDays,
          is_preferred: isPreferred ? 1 : 0,
          is_active: isActive ? 1 : 0,
        },
        whereScope: existing ? { organization_id: organizationId } : undefined,
      });

      await this.recordPriceHistory({
        organizationId,
        supplierId,
        medicineId,
        ratePaise: standardRatePaise,
        unit: purchaseUnit,
        effectiveCostPaise: standardRatePaise,
        sourceType: 'CONTRACT',
        referenceId: id,
      });

      return record as any;
    });
  }

  /**
   * Record price observation in history
   */
  static async recordPriceHistory(entry: {
    organizationId: string;
    supplierId: string;
    medicineId: string;
    ratePaise: number;
    unit?: string;
    schemeSummary?: string | null;
    effectiveCostPaise: number;
    sourceType: 'PURCHASE_INVOICE' | 'QUOTATION' | 'CONTRACT' | 'GRN';
    referenceId?: string | null;
    observedAt?: Date;
  }): Promise<SupplierPriceHistoryEntry> {
    const id = uuidv4();
    const nowIso = (entry.observedAt || new Date()).toISOString();

    const record = await dbMutate({
      table: 'supplier_price_history',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: entry.organizationId,
        supplier_id: entry.supplierId,
        medicine_id: entry.medicineId,
        rate_paise: entry.ratePaise,
        unit: entry.unit || 'strip',
        scheme_summary: entry.schemeSummary || null,
        effective_cost_paise: entry.effectiveCostPaise,
        observed_at: nowIso,
        source_type: entry.sourceType,
        reference_id: entry.referenceId || null,
      },
    });

    await dbExecute(
      `UPDATE supplier_products
       SET last_purchase_rate_paise = ?, last_supplied_at = ?
       WHERE organization_id = ? AND supplier_id = ? AND medicine_id = ?`,
      [entry.ratePaise, nowIso, entry.organizationId, entry.supplierId, entry.medicineId]
    );

    return record as any;
  }

  /**
   * Fetch price history for a medicine/supplier
   */
  static async getPriceHistory(params: {
    organizationId: string;
    medicineId?: string;
    supplierId?: string;
    limit?: number;
  }): Promise<SupplierPriceHistoryEntry[]> {
    const { organizationId, medicineId, supplierId } = params;
    const limit = Math.min(100, Math.max(1, Number(params.limit || 50)));
    let query = `
      SELECT sph.*, sup.name as supplier_name, med.name as medicine_name
      FROM supplier_price_history sph
      LEFT JOIN suppliers sup ON sup.id = sph.supplier_id OR sup._local_id = sph.supplier_id
      LEFT JOIN medicines med ON med.id = sph.medicine_id OR med._local_id = sph.medicine_id
      WHERE sph.organization_id = ? AND sph._deleted = 0
    `;
    const values: any[] = [organizationId];

    if (medicineId) {
      query += ` AND sph.medicine_id = ?`;
      values.push(medicineId);
    }
    if (supplierId) {
      query += ` AND sph.supplier_id = ?`;
      values.push(supplierId);
    }

    query += ` ORDER BY sph.observed_at DESC LIMIT ?`;
    values.push(limit);

    return dbQuery<SupplierPriceHistoryEntry>(query, values);
  }

  /**
   * Supplier Comparison Engine:
   * Compares all candidate suppliers for a product based on Rate, Scheme, Effective Cost, Lead Time, and Historical Fulfilment.
   */
  static async compareSuppliersForProduct(params: {
    organizationId: string;
    medicineId: string;
    requestedQuantity?: number;
  }): Promise<SupplierComparisonItem[]> {
    const { organizationId, medicineId, requestedQuantity = 10 } = params;

    const candidateRows = await dbQuery<any>(
      `SELECT sp.*, sup.name as supplier_name, sup.lead_time_days as supp_default_lead_time
       FROM supplier_products sp
       JOIN suppliers sup ON sup.id = sp.supplier_id OR sup._local_id = sp.supplier_id
       WHERE sp.organization_id = ?
         AND sp.medicine_id = ?
         AND sp.is_active = 1 AND sp._deleted = 0`,
      [organizationId, medicineId]
    );

    const results: SupplierComparisonItem[] = [];

    for (const row of candidateRows) {
      const standardRatePaise = Number(row.standard_rate_paise || 0);
      const standardRateRs = Money.toRupees(standardRatePaise);

      const schemeResult = await SupplierSchemeEngine.evaluateInwardScheme({
        organizationId,
        supplierId: row.supplier_id,
        medicineId,
        billedQuantity: requestedQuantity,
        purchasePrice: standardRateRs,
      });

      let schemeSummary = 'No Scheme';
      if (schemeResult.freeQuantity > 0) {
        schemeSummary = `Buy ${requestedQuantity} get ${schemeResult.freeQuantity} free`;
      } else if (schemeResult.tradeDiscountPct > 0) {
        schemeSummary = `${schemeResult.tradeDiscountPct}% Trade Discount`;
      }

      const effectiveCostPaise = schemeResult.effectiveUnitCostPaise;
      const effectiveCostRs = schemeResult.effectiveUnitCost;

      const leadTime = Number(row.lead_time_days || row.supp_default_lead_time || 2);
      const moq = Number(row.moq || 1);
      const isPreferred = Boolean(row.is_preferred);

      // Compute historical fill rate & on-time delivery when posted GRNs exist for this supplier
      const grnStats = await dbQueryOne<{ total_ordered: number | string; total_accepted: number | string }>(
        `SELECT COALESCE(SUM(gri.ordered_quantity), 0) as total_ordered, COALESCE(SUM(gri.accepted_quantity), 0) as total_accepted
         FROM goods_receipt_items gri
         JOIN goods_receipts grn ON grn.id = gri.grn_id OR grn._local_id = gri.grn_id
         WHERE grn.organization_id = ? AND grn.supplier_id = ? AND grn.status = 'POSTED' AND grn._deleted = 0 AND gri._deleted = 0`,
        [organizationId, row.supplier_id]
      );
      const totalOrd = Number(grnStats?.total_ordered || 0);
      const totalAcc = Number(grnStats?.total_accepted || 0);
      const fillRatePct = totalOrd > 0 ? Math.min(100, Math.round((totalAcc / totalOrd) * 10000) / 100) : 100;

      const deliveryStats = await dbQuery<{ expected_delivery_date?: string | null; received_at?: string | null }>(
        `SELECT po.expected_delivery_date, grn.received_at
         FROM goods_receipts grn
         LEFT JOIN purchase_orders po ON po.id = grn.po_id OR po._local_id = grn.po_id
         WHERE grn.organization_id = ? AND grn.supplier_id = ? AND grn.status = 'POSTED' AND grn._deleted = 0`,
        [organizationId, row.supplier_id]
      );
      let onTimeDeliveryPct = 100;
      if (deliveryStats.length > 0) {
        const onTimeCount = deliveryStats.filter(d => {
          if (!d.expected_delivery_date || !d.received_at) return true;
          return new Date(d.received_at).getTime() <= new Date(d.expected_delivery_date).getTime() + 86400000;
        }).length;
        onTimeDeliveryPct = Math.round((onTimeCount / deliveryStats.length) * 10000) / 100;
      }

      const score = Math.max(
        10,
        Math.min(100, Math.round(fillRatePct * 0.4 + onTimeDeliveryPct * 0.4 + 20 - leadTime * 2 + (isPreferred ? 5 : 0)))
      );

      results.push({
        supplierId: row.supplier_id,
        supplierName: row.supplier_name,
        standardRatePaise,
        standardRateRupees: standardRateRs,
        activeSchemeSummary: schemeSummary,
        effectiveCostPaise,
        effectiveCostRupees: effectiveCostRs,
        leadTimeDays: leadTime,
        moq,
        isPreferred,
        fillRatePct,
        onTimeDeliveryPct,
        overallScore: score,
      });
    }

    results.sort((a, b) => {
      if (a.effectiveCostPaise !== b.effectiveCostPaise) {
        return a.effectiveCostPaise - b.effectiveCostPaise;
      }
      return a.leadTimeDays - b.leadTimeDays;
    });

    return results;
  }
}
