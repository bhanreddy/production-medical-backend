// inventoryClassificationEngine.ts — ABC, Movement Velocity, Days of Cover, Ageing & Dead Stock Engine
import { v4 as uuidv4 } from 'uuid';
import { dbExecute, dbMutate, dbQuery, dbQueryOne, withDbTransaction } from '../../lib/repo';
import { ABCClass, MovementClass } from '../../domain/inventoryTypes';

export interface ClassificationMetric {
  medicineId: string;
  medicineName: string;
  category?: string;
  storeId: string | null;
  abcClass: ABCClass;
  movementClass: MovementClass;
  avgDailySales7d: number;
  avgDailySales30d: number;
  avgDailySales90d: number;
  daysOfCover: number;
  availableStock: number;
  onHandStock: number;
  totalSalesValuePaise90d: number;
  daysSinceLastSale: number;
  lastSaleDate: string | null;
}

export interface AgeingBucketSummary {
  bucket: string;
  batchCount: number;
  totalUnits: number;
  totalCostPaise: number;
  totalMrpPaise: number;
}

export class InventoryClassificationEngine {
  /**
   * Compute and cleanly upsert ABC & Movement Velocity classifications strictly within organizationId.
   */
  static async computeClassifications(params: {
    organizationId: string;
    storeId?: string | null;
  }): Promise<ClassificationMetric[]> {
    const { organizationId, storeId = null } = params;
    const now = new Date();
    const nowIso = now.toISOString();

    const ninetyDaysAgo = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000).toISOString();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

    // 1. Fetch tenant sales velocity over last 90 days (GROUP BY strict for PG)
    let salesQuery = `
      SELECT si.medicine_id,
             m.name AS medicine_name,
             m.category,
             COALESCE(SUM(CASE WHEN s.sale_date >= ? THEN COALESCE(si.base_quantity, si.quantity) ELSE 0 END), 0) AS units_7d,
             COALESCE(SUM(CASE WHEN s.sale_date >= ? THEN COALESCE(si.base_quantity, si.quantity) ELSE 0 END), 0) AS units_30d,
             COALESCE(SUM(COALESCE(si.base_quantity, si.quantity)), 0) AS units_90d,
             COALESCE(SUM(COALESCE(si.taxable_amount_paise, 0) + COALESCE(si.tax_amount_paise, 0)), 0) AS value_paise_90d,
             MAX(s.sale_date) AS last_sale_date
      FROM sale_items si
      JOIN sales s ON (s.id = si.sale_id OR s._local_id = si.sale_id) AND (s.is_return = 0 OR s.is_return IS NULL)
      JOIN medicines m ON (m.id = si.medicine_id OR m._local_id = si.medicine_id)
      WHERE s.organization_id = ? AND s.sale_date >= ? AND s._deleted = 0 AND si._deleted = 0
    `;
    const salesParams: any[] = [sevenDaysAgo, thirtyDaysAgo, organizationId, ninetyDaysAgo];

    if (storeId) {
      salesQuery += ' AND (s.store_id = ? OR s.store_id IS NULL)';
      salesParams.push(storeId);
    }
    salesQuery += ' GROUP BY si.medicine_id, m.name, m.category';

    const salesRows = await dbQuery<any>(salesQuery, salesParams);
    const salesMap = new Map<string, any>();
    for (const r of salesRows) {
      salesMap.set(r.medicine_id, r);
    }

    // 2. Fetch active medicines scoped strictly to this organization
    const allMedicines = await dbQuery<any>(
      `SELECT id, name, category FROM medicines m
       WHERE (m.organization_id = ? OR (m.organization_id IS NULL AND m.clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0)))
         AND m._deleted = 0 AND m.is_active = 1`,
      [organizationId, organizationId],
    );

    // 3. Fetch current stock availability per medicine
    let stockQuery = `
      SELECT ip.medicine_id,
             COALESCE(SUM(ip.quantity_on_hand), 0) AS total_on_hand,
             COALESCE(SUM(ip.quantity_available), 0) AS total_available
      FROM inventory_positions ip
      WHERE ip.organization_id = ? AND ip._deleted = 0
    `;
    const stockParams: any[] = [organizationId];
    if (storeId) {
      stockQuery += ' AND ip.store_id = ?';
      stockParams.push(storeId);
    }
    stockQuery += ' GROUP BY ip.medicine_id';

    const stockRows = await dbQuery<any>(stockQuery, stockParams);
    const stockMap = new Map<string, { onHand: number; available: number }>();
    for (const s of stockRows) {
      stockMap.set(s.medicine_id, {
        onHand: Number(s.total_on_hand || 0),
        available: Number(s.total_available || 0),
      });
    }

    // 4. ABC calculation
    const totalOrgSalesValue90d = salesRows.reduce((sum, r) => sum + Number(r.value_paise_90d || 0), 0);
    const sortedMedSales = [...salesRows].sort(
      (a, b) => Number(b.value_paise_90d || 0) - Number(a.value_paise_90d || 0),
    );

    let cumulativeValue = 0;
    const abcMap = new Map<string, ABCClass>();
    for (const item of sortedMedSales) {
      cumulativeValue += Number(item.value_paise_90d || 0);
      const pct = totalOrgSalesValue90d > 0 ? (cumulativeValue / totalOrgSalesValue90d) * 100 : 100;
      if (pct <= 70) abcMap.set(item.medicine_id, 'A');
      else if (pct <= 90) abcMap.set(item.medicine_id, 'B');
      else abcMap.set(item.medicine_id, 'C');
    }

    const results: ClassificationMetric[] = [];

    await withDbTransaction(async () => {
      for (const med of allMedicines) {
        const sales = salesMap.get(med.id);
        const stock = stockMap.get(med.id) || { onHand: 0, available: 0 };

        const units7d = Number(sales?.units_7d || 0);
        const units30d = Number(sales?.units_30d || 0);
        const units90d = Number(sales?.units_90d || 0);
        const value90d = Number(sales?.value_paise_90d || 0);

        const avgDaily7d = Number((units7d / 7).toFixed(4));
        const avgDaily30d = Number((units30d / 30).toFixed(4));
        const avgDaily90d = Number((units90d / 90).toFixed(4));

        const primaryDailyDemand = avgDaily30d > 0 ? avgDaily30d : avgDaily90d;
        const daysOfCover =
          primaryDailyDemand > 0
            ? Number((stock.available / primaryDailyDemand).toFixed(1))
            : stock.available > 0
              ? 999.0
              : 0.0;

        const lastSaleDate = sales?.last_sale_date ? new Date(sales.last_sale_date).toISOString() : null;
        let daysSinceLastSale = 999;
        if (lastSaleDate) {
          const diffMs = now.getTime() - new Date(lastSaleDate).getTime();
          daysSinceLastSale = Math.max(0, Math.floor(diffMs / (1000 * 60 * 60 * 24)));
        }

        let movementClass: MovementClass = 'NORMAL';
        if (stock.available > 0 && daysSinceLastSale > 180 && units90d === 0) {
          movementClass = 'DEAD_STOCK';
        } else if (stock.available > 0 && daysSinceLastSale > 90 && units90d === 0) {
          movementClass = 'NON_MOVING';
        } else if (primaryDailyDemand >= 5) {
          movementClass = 'FAST_MOVING';
        } else if (primaryDailyDemand > 0 && primaryDailyDemand < 1) {
          movementClass = 'SLOW_MOVING';
        } else if (primaryDailyDemand >= 1 && primaryDailyDemand < 5) {
          movementClass = 'NORMAL';
        } else if (stock.available === 0 && units90d === 0) {
          movementClass = 'NON_MOVING';
        }

        const abcClass = abcMap.get(med.id) || 'C';

        results.push({
          medicineId: med.id,
          medicineName: med.name,
          category: med.category,
          storeId,
          abcClass,
          movementClass,
          avgDailySales7d: avgDaily7d,
          avgDailySales30d: avgDaily30d,
          avgDailySales90d: avgDaily90d,
          daysOfCover,
          availableStock: stock.available,
          onHandStock: stock.onHand,
          totalSalesValuePaise90d: value90d,
          daysSinceLastSale,
          lastSaleDate,
        });

        // Deterministic upsert by (organization_id, store_id, medicine_id) — never create duplicate snapshot rows
        const existingSnap = await dbQueryOne<{ id: string }>(
          storeId
            ? 'SELECT id FROM inventory_classifications WHERE organization_id = ? AND store_id = ? AND medicine_id = ? LIMIT 1'
            : 'SELECT id FROM inventory_classifications WHERE organization_id = ? AND store_id IS NULL AND medicine_id = ? LIMIT 1',
          storeId ? [organizationId, storeId, med.id] : [organizationId, med.id],
        );

        if (existingSnap) {
          await dbExecute(
            `UPDATE inventory_classifications
             SET abc_class = ?, movement_class = ?, avg_daily_sales_7d = ?, avg_daily_sales_30d = ?,
                 avg_daily_sales_90d = ?, days_of_stock_cover = ?, last_sale_date = ?,
                 days_since_last_sale = ?, total_sales_units_90d = ?, total_sales_value_paise_90d = ?,
                 computed_at = ?, updated_at = ?
             WHERE id = ?`,
            [
              abcClass,
              movementClass,
              avgDaily7d,
              avgDaily30d,
              avgDaily90d,
              daysOfCover,
              lastSaleDate,
              daysSinceLastSale,
              units90d,
              value90d,
              nowIso,
              nowIso,
              existingSnap.id,
            ],
          );
        } else {
          const classId = uuidv4();
          await dbMutate({
            table: 'inventory_classifications',
            operation: 'INSERT',
            data: {
              id: classId,
              _local_id: classId,
              organization_id: organizationId,
              store_id: storeId,
              warehouse_id: null,
              medicine_id: med.id,
              abc_class: abcClass,
              movement_class: movementClass,
              avg_daily_sales_7d: avgDaily7d,
              avg_daily_sales_30d: avgDaily30d,
              avg_daily_sales_90d: avgDaily90d,
              days_of_stock_cover: daysOfCover,
              last_sale_date: lastSaleDate,
              days_since_last_sale: daysSinceLastSale,
              total_sales_units_90d: units90d,
              total_sales_value_paise_90d: value90d,
              computed_at: nowIso,
              created_at: nowIso,
              updated_at: nowIso,
            },
          });
        }
      }
    });

    return results;
  }

  static async getAgeingAnalysis(params: {
    organizationId: string;
    storeId?: string | null;
  }): Promise<{
    buckets: AgeingBucketSummary[];
    totalStockCostPaise: number;
    totalStockMrpPaise: number;
  }> {
    const { organizationId, storeId = null } = params;
    const now = new Date();

    let query = `
      SELECT mb.*,
             COALESCE(ip.quantity_on_hand, mb.quantity_remaining, 0) AS pos_on_hand
      FROM medicine_batches mb
      LEFT JOIN inventory_positions ip ON ip.batch_id = mb.id AND ip.organization_id = ? AND ip._deleted = 0
      WHERE mb._deleted = 0 AND (mb.is_disposed = 0 OR mb.is_disposed IS NULL)
        AND mb.quantity_remaining > 0
        AND (mb.organization_id = ? OR (mb.organization_id IS NULL AND mb.clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0)))
    `;
    const queryParams: any[] = [organizationId, organizationId, organizationId];

    if (storeId) {
      query += ' AND (mb.store_id = ? OR ip.store_id = ?)';
      queryParams.push(storeId, storeId);
    }

    const batches = await dbQuery<any>(query, queryParams);

    const bucketDefs = [
      { name: '0-30 days', min: 0, max: 30 },
      { name: '31-60 days', min: 31, max: 60 },
      { name: '61-90 days', min: 61, max: 90 },
      { name: '91-180 days', min: 91, max: 180 },
      { name: '181-365 days', min: 181, max: 365 },
      { name: '365+ days', min: 366, max: 99999 },
    ];

    const buckets: AgeingBucketSummary[] = bucketDefs.map((b) => ({
      bucket: b.name,
      batchCount: 0,
      totalUnits: 0,
      totalCostPaise: 0,
      totalMrpPaise: 0,
    }));

    let totalStockCostPaise = 0;
    let totalStockMrpPaise = 0;

    for (const b of batches) {
      const createdAt = new Date(b.created_at || now.toISOString());
      const ageDays = Math.max(0, Math.floor((now.getTime() - createdAt.getTime()) / (1000 * 60 * 60 * 24)));
      const units = Number(b.pos_on_hand || 0);
      const unitCost = Number(b.cost_price_paise || Math.round((b.purchase_price || 0) * 100));
      const unitMrp = Number(b.mrp_paise || Math.round((b.mrp || 0) * 100));

      const batchCost = units * unitCost;
      const batchMrp = units * unitMrp;

      totalStockCostPaise += batchCost;
      totalStockMrpPaise += batchMrp;

      for (let i = 0; i < bucketDefs.length; i++) {
        if (ageDays >= bucketDefs[i].min && ageDays <= bucketDefs[i].max) {
          buckets[i].batchCount++;
          buckets[i].totalUnits += units;
          buckets[i].totalCostPaise += batchCost;
          buckets[i].totalMrpPaise += batchMrp;
          break;
        }
      }
    }

    return {
      buckets,
      totalStockCostPaise,
      totalStockMrpPaise,
    };
  }
}
