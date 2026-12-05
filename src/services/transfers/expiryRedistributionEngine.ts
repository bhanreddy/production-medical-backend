// expiryRedistributionEngine.ts — Near-Expiry Stock Redistribution & Velocity-Matching Engine
import { dbQuery } from '../../lib/repo';
import { ExpiryRedistributionPlan } from '../../domain/transferTypes';

export class ExpiryRedistributionEngine {
  /**
   * Identify near-expiry batches in slow-moving stores and recommend
   * redistribution to fast-moving stores that can consume before expiry
   */
  static async evaluateExpiryRedistribution(params: {
    organizationId: string;
    nearExpiryDaysThreshold?: number;
    minDailyDemandRatio?: number;
  }): Promise<ExpiryRedistributionPlan[]> {
    const {
      organizationId,
      nearExpiryDaysThreshold = 90,
      minDailyDemandRatio = 2.0,
    } = params;

    const today = new Date();
    const todayStr = today.toISOString().split('T')[0];
    const sinceIso = new Date(today.getTime() - 30 * 86400000).toISOString();

    const [batches, candidateStores, salesRows] = await Promise.all([
      dbQuery<any>(
        `SELECT mb.id as batch_id, mb._local_id, mb.batch_number, mb.expiry_date, mb.medicine_id,
                m.name as medicine_name, ip.store_id, ip.quantity_available, s.name as store_name, s.display_name
         FROM medicine_batches mb
         JOIN medicines m ON m.id = mb.medicine_id OR m._local_id = mb.medicine_id
         JOIN inventory_positions ip ON (ip.batch_id = mb.id OR ip.batch_id = mb._local_id) AND ip.location_type = 'STORE'
         JOIN stores s ON s.id = ip.store_id OR s._local_id = ip.store_id
         WHERE ip.organization_id = ?
           AND (mb.organization_id = ? OR mb.organization_id IS NULL)
           AND mb.expiry_date > ?
           AND ip.quantity_available > 0
           AND mb._deleted = 0
           AND ip._deleted = 0`,
        [organizationId, organizationId, todayStr]
      ),
      dbQuery<any>(
        `SELECT s.id, s.name, s.display_name
         FROM stores s
         WHERE s.organization_id = ? AND s._deleted = 0`,
        [organizationId]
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

    const salesMap = new Map<string, number>();
    for (const s of salesRows) {
      salesMap.set(`${s.store_id}:${s.medicine_id}`, Number(s.sold || 0));
    }

    const plans: ExpiryRedistributionPlan[] = [];

    for (const batch of batches) {
      const expDate = new Date(batch.expiry_date);
      const daysUntilExpiry = Math.ceil((expDate.getTime() - today.getTime()) / 86400000);

      if (daysUntilExpiry > nearExpiryDaysThreshold) continue;

      const sourceQty = Number(batch.quantity_available);

      const srcSold = salesMap.get(`${batch.store_id}:${batch.medicine_id}`) || 0;
      const srcDailyDemand = Math.max(0.01, srcSold / 30);
      const srcProjectedConsumption = Math.floor(srcDailyDemand * daysUntilExpiry);
      const atRiskQty = Math.max(0, sourceQty - srcProjectedConsumption);

      if (atRiskQty <= 0) continue;

      let bestDest: any = null;
      let maxDestCapacity = 0;

      for (const cs of candidateStores) {
        if (cs.id === batch.store_id) continue;

        const destSold = salesMap.get(`${cs.id}:${batch.medicine_id}`) || 0;
        const destDailyDemand = destSold / 30;

        if (destDailyDemand >= srcDailyDemand * minDailyDemandRatio && destDailyDemand >= 1.0) {
          const destCapacity = Math.floor(destDailyDemand * daysUntilExpiry);
          if (destCapacity > maxDestCapacity) {
            maxDestCapacity = destCapacity;
            bestDest = {
              storeId: cs.id,
              storeName: cs.display_name || cs.name,
              dailyDemand: destDailyDemand,
              capacity: destCapacity,
            };
          }
        }
      }

      if (bestDest && maxDestCapacity >= 5) {
        const recommendedQty = Math.min(atRiskQty, maxDestCapacity);
        plans.push({
          medicineId: batch.medicine_id,
          medicineName: batch.medicine_name,
          batchId: batch.batch_id,
          batchNumber: batch.batch_number,
          expiryDate: batch.expiry_date,
          daysUntilExpiry,
          sourceStoreId: batch.store_id,
          sourceStoreName: batch.display_name || batch.store_name,
          sourceQuantity: sourceQty,
          sourceDailyDemand: srcDailyDemand,
          sourceProjectedConsumption: srcProjectedConsumption,
          sourceAtRiskQuantity: atRiskQty,
          destinationStoreId: bestDest.storeId,
          destinationStoreName: bestDest.storeName,
          destinationDailyDemand: bestDest.dailyDemand,
          destinationCapacityBeforeExpiry: bestDest.capacity,
          recommendedTransferQuantity: recommendedQty,
          isFeasible: true,
          reason: `Destination velocity (${bestDest.dailyDemand.toFixed(1)}/day) can consume ${recommendedQty} units before expiry in ${daysUntilExpiry} days`,
        });
      } else {
        plans.push({
          medicineId: batch.medicine_id,
          medicineName: batch.medicine_name,
          batchId: batch.batch_id,
          batchNumber: batch.batch_number,
          expiryDate: batch.expiry_date,
          daysUntilExpiry,
          sourceStoreId: batch.store_id,
          sourceStoreName: batch.display_name || batch.store_name,
          sourceQuantity: sourceQty,
          sourceDailyDemand: srcDailyDemand,
          sourceProjectedConsumption: srcProjectedConsumption,
          sourceAtRiskQuantity: atRiskQty,
          destinationStoreId: '',
          destinationStoreName: 'None Eligible',
          destinationDailyDemand: 0,
          destinationCapacityBeforeExpiry: 0,
          recommendedTransferQuantity: 0,
          isFeasible: false,
          reason: 'No branch store possesses sufficient sales velocity to absorb near-expiry units; supplier return or markdown recommended',
        });
      }
    }

    return plans;
  }
}
