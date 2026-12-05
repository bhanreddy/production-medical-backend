// reorderEngine.ts — Demand-Driven Reorder, Pack Rounding & Replenishment Engine
import { dbQuery } from '../../lib/repo';
import {
  ReorderRecommendationResult,
  ReplenishmentType,
} from '../../domain/inventoryTypes';
import { InventoryClassificationEngine } from './inventoryClassificationEngine';
import { InventoryAlertEngine } from './inventoryAlertEngine';

export class ReorderEngine {
  /**
   * Calculate reorder recommendations strictly within organizationId using open purchase orders.
   */
  static async getReorderRecommendations(params: {
    organizationId: string;
    storeId?: string | null;
    defaultLeadTimeDays?: number;
    defaultSafetyStockDays?: number;
  }): Promise<ReorderRecommendationResult[]> {
    const {
      organizationId,
      storeId = null,
      defaultLeadTimeDays = 5,
      defaultSafetyStockDays = 7,
    } = params;

    const classifications = await InventoryClassificationEngine.computeClassifications({
      organizationId,
      storeId,
    });

    // 2. Fetch genuinely open incoming purchase orders (ordered_quantity - received_quantity)
    let pendingPoQuery = `
      SELECT poi.medicine_id,
             COALESCE(SUM(GREATEST(0, COALESCE(poi.ordered_quantity, 0) - COALESCE(poi.received_quantity, 0))), 0) AS incoming_qty
      FROM purchase_order_items poi
      JOIN purchase_orders po ON (po.id = poi.po_id OR po._local_id = poi.po_id)
      WHERE po.organization_id = ?
        AND po._deleted = 0
        AND poi._deleted = 0
        AND po.status IN ('APPROVED', 'ISSUED', 'SENT', 'CONFIRMED', 'SENT_TO_SUPPLIER', 'ACKNOWLEDGED', 'PARTIALLY_RECEIVED')
    `;
    const poParams: any[] = [organizationId];
    if (storeId) {
      pendingPoQuery += ' AND (po.store_id = ? OR po.store_id IS NULL)';
      poParams.push(storeId);
    }
    pendingPoQuery += ' GROUP BY poi.medicine_id';

    const poRows = await dbQuery<{ medicine_id: string; incoming_qty: number }>(pendingPoQuery, poParams);
    const poMap = new Map<string, number>();
    for (const r of poRows) {
      poMap.set(r.medicine_id, Number(r.incoming_qty || 0));
    }

    // 3. Fetch warehouse stock availability for organization
    const warehouses = await dbQuery<{ id: string }>(
      'SELECT id FROM warehouses WHERE organization_id = ? AND _deleted = 0',
      [organizationId],
    );

    const warehouseStockMap = new Map<string, number>();
    for (const w of warehouses) {
      const whAvail = await dbQuery<{ medicine_id: string; wh_avail: number }>(
        `SELECT medicine_id, COALESCE(SUM(quantity_available), 0) AS wh_avail
         FROM inventory_positions
         WHERE organization_id = ? AND warehouse_id = ? AND _deleted = 0
         GROUP BY medicine_id`,
        [organizationId, w.id],
      );
      for (const wa of whAvail) {
        warehouseStockMap.set(
          wa.medicine_id,
          (warehouseStockMap.get(wa.medicine_id) || 0) + Number(wa.wh_avail || 0),
        );
      }
    }

    // 4. Fetch medicine master configurations scoped to organization
    const medConfigs = await dbQuery<any>(
      `SELECT m.id, m.name, m.minimum_order_quantity, m.reorder_level, m.reorder_quantity,
              m.units_per_pack, m.conversion_factor
       FROM medicines m
       WHERE (m.organization_id = ? OR (m.organization_id IS NULL AND m.clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0)))
         AND m._deleted = 0 AND m.is_active = 1`,
      [organizationId, organizationId],
    );
    const configMap = new Map<string, any>();
    for (const m of medConfigs) {
      configMap.set(m.id, m);
    }

    const recommendations: ReorderRecommendationResult[] = [];

    for (const item of classifications) {
      const config = configMap.get(item.medicineId);
      const avgDailyDemand = item.avgDailySales30d > 0 ? item.avgDailySales30d : item.avgDailySales90d;

      const leadTimeDays = defaultLeadTimeDays;
      const safetyStockUnits =
        config?.reorder_level && config.reorder_level > 0
          ? Number(config.reorder_level)
          : Math.ceil(avgDailyDemand * defaultSafetyStockDays);

      const leadTimeDemand = avgDailyDemand * leadTimeDays;
      const reorderPoint = Math.ceil(leadTimeDemand + safetyStockUnits);

      const available = item.availableStock;
      const reserved = item.onHandStock - item.availableStock;
      const incomingPo = poMap.get(item.medicineId) || 0;

      const effectivePosition = available + incomingPo;
      const deficit = reorderPoint - effectivePosition;

      if (deficit > 0 || (available <= 0 && avgDailyDemand > 0)) {
        const rawDeficit = Math.max(deficit, avgDailyDemand > 0 ? Math.ceil(avgDailyDemand * 14) : 10);
        const packSize = Number(config?.units_per_pack || config?.conversion_factor || 1) || 1;
        const moq = Number(config?.minimum_order_quantity || 1) || 1;

        let recommendedQty = Math.ceil(rawDeficit / packSize) * packSize;
        if (recommendedQty < moq) {
          recommendedQty = Math.ceil(moq / packSize) * packSize;
        }

        const warehouseAvail = warehouseStockMap.get(item.medicineId) || 0;
        let recommendedType: ReplenishmentType = 'SUPPLIER_PURCHASE';
        let reason = `Stock below reorder point (${reorderPoint} units). Current available: ${available}, Incoming PO: ${incomingPo}.`;

        if (warehouseAvail >= recommendedQty) {
          recommendedType = 'WAREHOUSE_REPLENISHMENT_CANDIDATE';
          reason = `Central warehouse has ${warehouseAvail} units available. Transfer recommended before supplier purchase.`;
        }

        const confidenceScore = avgDailyDemand > 0 ? 0.95 : 0.6;

        // Wire alert creation on deficit / stockout
        await InventoryAlertEngine.createOrUpdateAlert({
          organizationId,
          storeId,
          medicineId: item.medicineId,
          alertType: available <= 0 ? 'STOCKOUT' : 'LOW_STOCK',
          severity: available <= 0 ? 'CRITICAL' : 'WARNING',
          title: available <= 0 ? `Stockout: ${item.medicineName}` : `Low Stock: ${item.medicineName}`,
          message: reason,
          metadata: { available, reorderPoint, recommendedQty, incomingPo },
        });

        recommendations.push({
          medicineId: item.medicineId,
          medicineName: item.medicineName,
          organizationId,
          storeId,
          availableStock: available,
          reservedStock: reserved,
          incomingPoStock: incomingPo,
          avgDailyDemand,
          leadTimeDays,
          safetyStockUnits,
          daysOfCover: item.daysOfCover,
          reorderPoint,
          calculatedDeficit: rawDeficit,
          recommendedQuantity: recommendedQty,
          recommendedType,
          packSize,
          minimumOrderQuantity: moq,
          reason,
          confidenceScore,
          warehouseAvailableUnits: warehouseAvail,
        });
      }
    }

    return recommendations;
  }
}
