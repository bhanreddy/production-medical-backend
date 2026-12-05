// internalReplenishmentEngine.ts — Central Warehouse Replenishment & Decision Optimization Engine
import { dbQuery, dbQueryOne } from '../../lib/repo';
import { AppError } from '../../lib/appError';
import { ReplenishmentDecision, TransferPriority } from '../../domain/transferTypes';
import { StockTransferService } from './stockTransferService';

export class InternalReplenishmentEngine {
  /**
   * Evaluate replenishment demand across a destination store (batched O(1) queries)
   */
  static async evaluateStoreReplenishment(params: {
    organizationId: string;
    destinationStoreId: string;
    lookbackDays?: number;
    leadTimeDays?: number;
    safetyStockDays?: number;
  }): Promise<ReplenishmentDecision[]> {
    const {
      organizationId,
      destinationStoreId,
      lookbackDays = 30,
      leadTimeDays = 3,
      safetyStockDays = 7,
    } = params;

    const store = await dbQueryOne<any>(
      `SELECT id, _local_id, name, display_name, warehouse_served_by
       FROM stores
       WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0`,
      [destinationStoreId, destinationStoreId, organizationId]
    );

    if (!store) throw new AppError(404, `Store not found: ${destinationStoreId}`);

    const destinationStoreName = store.display_name || store.name;

    const medicines = await dbQuery<any>(
      `SELECT m.id, m._local_id, m.name, m.reorder_level, m.min_stock, m.max_stock
       FROM medicines m
       WHERE m.organization_id = ? AND m._deleted = 0`,
      [organizationId]
    );

    let primaryWarehouseId = store.warehouse_served_by;
    if (!primaryWarehouseId) {
      const defaultWh = await dbQueryOne<any>(
        `SELECT id FROM warehouses WHERE organization_id = ? AND _deleted = 0 LIMIT 1`,
        [organizationId]
      );
      primaryWarehouseId = defaultWh?.id;
    }

    const sinceLookbackIso = new Date(Date.now() - lookbackDays * 86400000).toISOString();
    const since30Iso = new Date(Date.now() - 30 * 86400000).toISOString();
    const todayStr = new Date().toISOString().split('T')[0];

    const [otherStores, whRow, storePosRows, storeBatchFallbackRows, whPosRows, lookbackSalesRows, otherSalesRows, incomingTrfRows, pendingPoRows] = await Promise.all([
      dbQuery<any>(
        `SELECT s.id, s.name, s.display_name
         FROM stores s
         WHERE s.organization_id = ? AND s.id != ? AND s._deleted = 0`,
        [organizationId, store.id]
      ),
      primaryWarehouseId
        ? dbQueryOne<any>('SELECT name FROM warehouses WHERE id = ? AND organization_id = ?', [primaryWarehouseId, organizationId])
        : Promise.resolve(null),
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
      primaryWarehouseId
        ? dbQuery<{ medicine_id: string; total_avail: number }>(
            `SELECT medicine_id, COALESCE(SUM(quantity_available), 0) AS total_avail
             FROM inventory_positions
             WHERE organization_id = ? AND location_type = 'WAREHOUSE' AND warehouse_id = ? AND _deleted = 0
             GROUP BY medicine_id`,
            [organizationId, primaryWarehouseId]
          )
        : Promise.resolve([]),
      dbQuery<{ medicine_id: string; total_sold: number }>(
        `SELECT si.medicine_id, COALESCE(SUM(si.quantity), 0) AS total_sold
         FROM sale_items si
         JOIN sales s ON (s.id = si.sale_id OR s._local_id = si.sale_id)
         WHERE s.store_id = ? AND s.created_at >= ? AND (s.status IS NULL OR s.status = 'COMPLETED')
           AND (s.is_return = 0 OR s.is_return IS NULL) AND s._deleted = 0 AND si._deleted = 0
         GROUP BY si.medicine_id`,
        [store.id, sinceLookbackIso]
      ),
      dbQuery<{ store_id: string; medicine_id: string; sold: number }>(
        `SELECT s.store_id, si.medicine_id, COALESCE(SUM(si.quantity), 0) AS sold
         FROM sale_items si
         JOIN sales s ON s.id = si.sale_id OR s._local_id = si.sale_id
         WHERE s.organization_id = ? AND s.store_id IS NOT NULL AND s.store_id != ? AND s.created_at >= ?
           AND (s.is_return = 0 OR s.is_return IS NULL) AND s._deleted = 0 AND si._deleted = 0
         GROUP BY s.store_id, si.medicine_id`,
        [organizationId, store.id, since30Iso]
      ),
      dbQuery<{ medicine_id: string; pending_qty: number }>(
        `SELECT sti.medicine_id, COALESCE(SUM(sti.requested_quantity - sti.received_quantity), 0) AS pending_qty
         FROM stock_transfer_items sti
         JOIN stock_transfers st ON st.id = sti.transfer_id
         WHERE st.organization_id = ? AND st.destination_location_id = ?
           AND st.status IN ('REQUESTED', 'APPROVED', 'READY_TO_PICK', 'PICKING', 'PICKED', 'PACKED', 'DISPATCHED', 'IN_TRANSIT', 'PARTIALLY_RECEIVED')
           AND st._deleted = 0
         GROUP BY sti.medicine_id`,
        [organizationId, store.id]
      ),
      dbQuery<{ medicine_id: string; pending_po_qty: number }>(
        `SELECT poi.medicine_id, COALESCE(SUM(poi.ordered_quantity - poi.received_quantity), 0) AS pending_po_qty
         FROM purchase_order_items poi
         JOIN purchase_orders po ON po.id = poi.po_id
         WHERE po.organization_id = ? AND po.store_id = ?
           AND po.status IN ('APPROVED', 'ISSUED', 'SENT', 'CONFIRMED', 'PARTIALLY_RECEIVED')
           AND po._deleted = 0
         GROUP BY poi.medicine_id`,
        [organizationId, store.id]
      ),
    ]);

    const storeAvailMap = new Map<string, number>();
    for (const p of storePosRows) {
      storeAvailMap.set(`${p.store_id}:${p.medicine_id}`, Number(p.total_avail || 0));
    }
    for (const b of storeBatchFallbackRows) {
      const k = `${b.store_id}:${b.medicine_id}`;
      if (!storeAvailMap.has(k)) storeAvailMap.set(k, Number(b.total_rem || 0));
    }
    const whAvailMap = new Map<string, number>();
    for (const w of whPosRows) whAvailMap.set(w.medicine_id, Number(w.total_avail || 0));
    const lookbackSalesMap = new Map<string, number>();
    for (const r of lookbackSalesRows) lookbackSalesMap.set(r.medicine_id, Number(r.total_sold || 0));
    const otherSalesMap = new Map<string, number>();
    for (const r of otherSalesRows) otherSalesMap.set(`${r.store_id}:${r.medicine_id}`, Number(r.sold || 0));
    const incomingTrfMap = new Map<string, number>();
    for (const r of incomingTrfRows) incomingTrfMap.set(r.medicine_id, Number(r.pending_qty || 0));
    const pendingPoMap = new Map<string, number>();
    for (const r of pendingPoRows) pendingPoMap.set(r.medicine_id, Number(r.pending_po_qty || 0));

    const whName = whRow?.name || 'Central Warehouse';
    const decisions: ReplenishmentDecision[] = [];

    for (const med of medicines) {
      const currentAvailable = storeAvailMap.get(`${store.id}:${med.id}`) || 0;
      const totalSold = lookbackSalesMap.get(med.id) || 0;
      const avgDailyDemand = Math.max(0.1, totalSold / lookbackDays);

      const leadDemand = avgDailyDemand * leadTimeDays;
      const safetyStock = avgDailyDemand * safetyStockDays;
      const targetStock = Math.max(Number(med.reorder_level || 0), Math.ceil(leadDemand + safetyStock));
      const daysOfCover = avgDailyDemand > 0 ? Math.round(currentAvailable / avgDailyDemand) : 999;

      const incomingTransferQty = incomingTrfMap.get(med.id) || 0;
      const pendingPoQty = pendingPoMap.get(med.id) || 0;
      const totalIncoming = incomingTransferQty + pendingPoQty;

      const deficit = Math.max(0, targetStock - (currentAvailable + totalIncoming));

      if (deficit <= 0) {
        decisions.push({
          medicineId: med.id,
          medicineName: med.name,
          destinationStoreId,
          destinationStoreName,
          currentAvailableStock: currentAvailable,
          daysOfCover,
          targetStock,
          deficitQuantity: 0,
          incomingQuantity: totalIncoming,
          netRequiredQuantity: 0,
          decisionType: totalIncoming > 0 ? 'WAIT_FOR_INCOMING' : 'NO_ACTION',
          priority: 'LOW',
          reason: totalIncoming > 0 ? `Covered by incoming pipeline (${totalIncoming} units)` : 'Stock level healthy',
        });
        continue;
      }

      let priority: TransferPriority = 'NORMAL';
      if (currentAvailable === 0) priority = 'CRITICAL';
      else if (daysOfCover < 3) priority = 'URGENT';
      else if (daysOfCover < 7) priority = 'HIGH';

      const whAvail = primaryWarehouseId ? (whAvailMap.get(med.id) || 0) : 0;

      if (whAvail >= deficit) {
        decisions.push({
          medicineId: med.id,
          medicineName: med.name,
          destinationStoreId,
          destinationStoreName,
          currentAvailableStock: currentAvailable,
          daysOfCover,
          targetStock,
          deficitQuantity: deficit,
          incomingQuantity: totalIncoming,
          netRequiredQuantity: deficit,
          decisionType: 'WAREHOUSE_TRANSFER',
          suggestedSourceLocationType: 'WAREHOUSE',
          suggestedSourceLocationId: primaryWarehouseId,
          suggestedSourceLocationName: whName,
          suggestedSourceAvailableStock: whAvail,
          recommendedTransferQuantity: deficit,
          priority,
          reason: `Available in Central Warehouse (${whAvail} units)`,
        });
      } else if (whAvail > 0) {
        decisions.push({
          medicineId: med.id,
          medicineName: med.name,
          destinationStoreId,
          destinationStoreName,
          currentAvailableStock: currentAvailable,
          daysOfCover,
          targetStock,
          deficitQuantity: deficit,
          incomingQuantity: totalIncoming,
          netRequiredQuantity: deficit,
          decisionType: 'WAREHOUSE_TRANSFER',
          suggestedSourceLocationType: 'WAREHOUSE',
          suggestedSourceLocationId: primaryWarehouseId,
          suggestedSourceLocationName: whName,
          suggestedSourceAvailableStock: whAvail,
          recommendedTransferQuantity: whAvail,
          priority,
          reason: `Partial warehouse stock (${whAvail} of ${deficit} needed)`,
        });
      } else {
        let bestStoreCandidate: any = null;
        let maxTransferable = 0;

        for (const os of otherStores) {
          const osAvail = storeAvailMap.get(`${os.id}:${med.id}`) || 0;
          const osSold = otherSalesMap.get(`${os.id}:${med.id}`) || 0;
          const osDaily = Math.max(0.1, osSold / 30);
          const osProtected = Math.ceil(osDaily * 7);
          const transferable = Math.max(0, osAvail - osProtected);

          if (transferable > maxTransferable) {
            maxTransferable = transferable;
            bestStoreCandidate = {
              storeId: os.id,
              name: os.display_name || os.name,
              available: osAvail,
              transferable,
            };
          }
        }

        if (bestStoreCandidate && maxTransferable >= Math.min(deficit, 10)) {
          decisions.push({
            medicineId: med.id,
            medicineName: med.name,
            destinationStoreId,
            destinationStoreName,
            currentAvailableStock: currentAvailable,
            daysOfCover,
            targetStock,
            deficitQuantity: deficit,
            incomingQuantity: totalIncoming,
            netRequiredQuantity: deficit,
            decisionType: 'STORE_REBALANCE',
            suggestedSourceLocationType: 'STORE',
            suggestedSourceLocationId: bestStoreCandidate.storeId,
            suggestedSourceLocationName: bestStoreCandidate.name,
            suggestedSourceAvailableStock: bestStoreCandidate.available,
            recommendedTransferQuantity: Math.min(deficit, maxTransferable),
            priority,
            reason: `Excess available at ${bestStoreCandidate.name} (${maxTransferable} transferable units)`,
          });
        } else {
          decisions.push({
            medicineId: med.id,
            medicineName: med.name,
            destinationStoreId,
            destinationStoreName,
            currentAvailableStock: currentAvailable,
            daysOfCover,
            targetStock,
            deficitQuantity: deficit,
            incomingQuantity: totalIncoming,
            netRequiredQuantity: deficit,
            decisionType: 'EXTERNAL_PROCUREMENT',
            priority,
            reason: 'No internal stock available across warehouse or branch stores',
          });
        }
      }
    }

    return decisions;
  }

  /**
   * Convert recommended decisions into automated Stock Transfer Requests
   */
  static async createTransferFromReplenishment(params: {
    organizationId: string;
    destinationStoreId: string;
    decisions: ReplenishmentDecision[];
    requestedBy: string;
  }): Promise<any[]> {
    const { organizationId, destinationStoreId, decisions, requestedBy } = params;

    const bySource = new Map<string, ReplenishmentDecision[]>();
    for (const d of decisions) {
      if (
        (d.decisionType === 'WAREHOUSE_TRANSFER' || d.decisionType === 'STORE_REBALANCE') &&
        d.suggestedSourceLocationId &&
        (d.recommendedTransferQuantity || 0) > 0
      ) {
        const key = `${d.suggestedSourceLocationType}:${d.suggestedSourceLocationId}`;
        const list = bySource.get(key) || [];
        list.push(d);
        bySource.set(key, list);
      }
    }

    const createdTransfers: any[] = [];
    for (const [key, items] of bySource.entries()) {
      const [srcType, srcId] = key.split(':');
      const trfType = srcType === 'WAREHOUSE' ? 'WAREHOUSE_TO_STORE' : 'STORE_TO_STORE';

      const transfer = await StockTransferService.createTransfer({
        organizationId,
        transferType: trfType as any,
        sourceLocationType: srcType as any,
        sourceLocationId: srcId,
        destinationLocationType: 'STORE',
        destinationLocationId: destinationStoreId,
        priority: items.some((i) => i.priority === 'CRITICAL') ? 'CRITICAL' : 'HIGH',
        reason: srcType === 'WAREHOUSE' ? 'WAREHOUSE_REPLENISHMENT' : 'STORE_REBALANCING',
        requestedBy,
        notes: `Central Replenishment generation for ${items.length} items`,
        items: items.map((i) => ({
          medicineId: i.medicineId,
          requestedQuantity: i.recommendedTransferQuantity || 1,
        })),
      });

      createdTransfers.push(transfer);
    }

    return createdTransfers;
  }
}
