// storeRebalancingEngine.ts — Cross-Store Stock Rebalancing & Source Protection Engine
import { dbQuery } from '../../lib/repo';
import { RebalancingRecommendation, TransferPriority } from '../../domain/transferTypes';

export class StoreRebalancingEngine {
  /**
   * Identify excess stock in Store A and matching deficit in Store B
   * strictly protecting Store A's own demand (constant O(1) batched queries)
   */
  static async evaluateRebalancing(params: {
    organizationId: string;
    safetyStockDays?: number;
    minExcessDays?: number;
  }): Promise<RebalancingRecommendation[]> {
    const { organizationId, safetyStockDays = 7, minExcessDays = 14 } = params;

    const stores = await dbQuery<any>(
      `SELECT id, _local_id, store_code, name, display_name
       FROM stores
       WHERE organization_id = ? AND status = 'active' AND _deleted = 0`,
      [organizationId]
    );

    if (stores.length < 2) return [];

    const medicines = await dbQuery<any>(
      `SELECT id, _local_id, name, reorder_level
       FROM medicines
       WHERE organization_id = ? AND _deleted = 0`,
      [organizationId]
    );

    const sinceIso = new Date(Date.now() - 30 * 86400000).toISOString();
    const todayStr = new Date().toISOString().split('T')[0];

    const [posRows, batchRows, salesRows] = await Promise.all([
      dbQuery<{ store_id: string; medicine_id: string; total_avail: number }>(
        `SELECT store_id, medicine_id, COALESCE(SUM(quantity_available), 0) AS total_avail
         FROM inventory_positions
         WHERE organization_id = ? AND location_type = 'STORE' AND store_id IS NOT NULL AND _deleted = 0
         GROUP BY store_id, medicine_id`,
        [organizationId]
      ),
      dbQuery<{ store_id: string; medicine_id: string; total_rem: number }>(
        `SELECT store_id, medicine_id, COALESCE(SUM(quantity_remaining), 0) AS total_rem
         FROM medicine_batches
         WHERE organization_id = ? AND store_id IS NOT NULL AND quantity_remaining > 0
           AND _deleted = 0 AND (is_disposed = 0 OR is_disposed IS NULL)
           AND (is_recalled = 0 OR is_recalled IS NULL)
           AND (expiry_date IS NULL OR expiry_date > ?)
         GROUP BY store_id, medicine_id`,
        [organizationId, todayStr]
      ),
      dbQuery<{ store_id: string; medicine_id: string; sold: number }>(
        `SELECT s.store_id, si.medicine_id, COALESCE(SUM(si.quantity), 0) AS sold
         FROM sale_items si
         JOIN sales s ON s.id = si.sale_id OR s._local_id = si.sale_id
         WHERE s.organization_id = ? AND s.store_id IS NOT NULL AND s.created_at >= ?
           AND (s.is_return = 0 OR s.is_return IS NULL) AND s._deleted = 0 AND si._deleted = 0
         GROUP BY s.store_id, si.medicine_id`,
        [organizationId, sinceIso]
      ),
    ]);

    const availMap = new Map<string, number>();
    for (const p of posRows) {
      availMap.set(`${p.store_id}:${p.medicine_id}`, Number(p.total_avail || 0));
    }
    for (const b of batchRows) {
      const k = `${b.store_id}:${b.medicine_id}`;
      if (!availMap.has(k)) {
        availMap.set(k, Number(b.total_rem || 0));
      }
    }

    const salesMap = new Map<string, number>();
    for (const s of salesRows) {
      salesMap.set(`${s.store_id}:${s.medicine_id}`, Number(s.sold || 0));
    }

    const recommendations: RebalancingRecommendation[] = [];

    for (const med of medicines) {
      const storeStats: Array<{
        storeId: string;
        storeName: string;
        available: number;
        dailyDemand: number;
        daysCover: number;
        protectedStock: number;
        transferable: number;
        deficit: number;
      }> = [];

      for (const store of stores) {
        const key = `${store.id}:${med.id}`;
        const available = availMap.get(key) || 0;
        const sold = salesMap.get(key) || 0;
        const dailyDemand = Math.max(0.05, sold / 30);
        const daysCover = dailyDemand > 0 ? Math.round(available / dailyDemand) : 999;
        const protectedStock = Math.ceil(dailyDemand * safetyStockDays);
        const transferable = Math.max(0, available - protectedStock);
        const targetStock = Math.ceil(dailyDemand * 14);
        const deficit = Math.max(0, targetStock - available);

        storeStats.push({
          storeId: store.id,
          storeName: store.display_name || store.name,
          available,
          dailyDemand,
          daysCover,
          protectedStock,
          transferable,
          deficit,
        });
      }

      const excessStores = storeStats.filter((s) => s.daysCover >= minExcessDays && s.transferable >= 5);
      const deficitStores = storeStats.filter((s) => s.daysCover < safetyStockDays && s.deficit > 0);

      for (const excess of excessStores) {
        for (const deficit of deficitStores) {
          if (excess.storeId === deficit.storeId) continue;
          if (excess.transferable <= 0) break;

          const transferQty = Math.min(excess.transferable, deficit.deficit);
          if (transferQty >= 5) {
            let priority: TransferPriority = 'NORMAL';
            if (deficit.available === 0) priority = 'CRITICAL';
            else if (deficit.daysCover < 3) priority = 'URGENT';

            recommendations.push({
              medicineId: med.id,
              medicineName: med.name,
              sourceStoreId: excess.storeId,
              sourceStoreName: excess.storeName,
              sourceOnHand: excess.available,
              sourceAvailable: excess.available,
              sourceDailyDemand: excess.dailyDemand,
              sourceProtectedStock: excess.protectedStock,
              sourceTransferableQuantity: excess.transferable,
              destinationStoreId: deficit.storeId,
              destinationStoreName: deficit.storeName,
              destinationOnHand: deficit.available,
              destinationDailyDemand: deficit.dailyDemand,
              destinationDaysCover: deficit.daysCover,
              recommendedTransferQuantity: transferQty,
              priority,
            });

            excess.transferable -= transferQty;
            deficit.deficit -= transferQty;
          }
        }
      }
    }

    return recommendations;
  }
}
