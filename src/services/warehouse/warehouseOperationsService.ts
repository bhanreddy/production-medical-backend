// warehouseOperationsService.ts — Warehouse Bins, Bin Tracking, Pick Sequencing & Operational Queues Engine
import { AppError } from '../../lib/appError';
import { dbQuery, dbQueryOne, dbExecute, dbMutate, isPostgresActive, withDbTransaction } from '../../lib/repo';
import { v4 as uuidv4 } from 'uuid';
import { WarehouseBin } from '../../domain/transferTypes';

export class WarehouseOperationsService {
  /**
   * List all bins for a warehouse
   */
  static async listBins(organizationId: string, warehouseId: string): Promise<WarehouseBin[]> {
    const wh = await dbQueryOne<any>(
      `SELECT id FROM warehouses WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0`,
      [warehouseId, warehouseId, organizationId]
    );
    if (!wh) throw new AppError(404, 'Warehouse not found in this organization', 'WAREHOUSE_NOT_FOUND');

    const rows = await dbQuery<any>(
      `SELECT * FROM warehouse_bins
       WHERE organization_id = ?
         AND (warehouse_id = ? OR warehouse_id = ?)
         AND _deleted = 0
       ORDER BY pick_sequence ASC, bin_code ASC`,
      [organizationId, wh.id, warehouseId]
    );

    return rows.map((r) => ({
      ...r,
      pick_sequence: Number(r.pick_sequence || 100),
      is_active: Boolean(r.is_active),
    }));
  }

  /**
   * Create or configure a warehouse bin (validates warehouse tenant ownership)
   */
  static async createBin(params: {
    organizationId: string;
    warehouseId: string;
    binCode: string;
    binName: string;
    zone?: string;
    rack?: string;
    shelf?: string;
    binType?: 'STORAGE' | 'STAGING' | 'PICKING' | 'PACKING' | 'COLD_ROOM' | 'QUARANTINE' | 'RECALL' | 'DAMAGE';
    pickSequence?: number;
  }): Promise<WarehouseBin> {
    const {
      organizationId,
      warehouseId,
      binCode,
      binName,
      zone,
      rack,
      shelf,
      binType = 'STORAGE',
      pickSequence = 100,
    } = params;

    if (!binCode || !binCode.trim()) throw new AppError(400, 'binCode is required');
    if (!binName || !binName.trim()) throw new AppError(400, 'binName is required');

    const wh = await dbQueryOne<any>(
      `SELECT id FROM warehouses WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0`,
      [warehouseId, warehouseId, organizationId]
    );
    if (!wh) throw new AppError(404, 'Warehouse not found in this organization');

    const normalizedCode = binCode.trim().toUpperCase();
    const duplicate = await dbQueryOne<any>(
      `SELECT id FROM warehouse_bins WHERE organization_id = ? AND warehouse_id = ? AND bin_code = ? AND _deleted = 0 LIMIT 1`,
      [organizationId, wh.id, normalizedCode]
    );
    if (duplicate) {
      throw new AppError(409, `Bin code ${normalizedCode} already exists in this warehouse`);
    }

    const binId = uuidv4();
    const nowIso = new Date().toISOString();

    const bin = await dbMutate({
      table: 'warehouse_bins',
      operation: 'INSERT',
      data: {
        id: binId,
        _local_id: binId,
        organization_id: organizationId,
        warehouse_id: wh.id,
        bin_code: normalizedCode,
        bin_name: binName.trim(),
        zone: zone ? zone.trim().toUpperCase() : null,
        rack: rack ? rack.trim().toUpperCase() : null,
        shelf: shelf ? shelf.trim().toUpperCase() : null,
        bin_type: binType,
        pick_sequence: pickSequence,
        is_active: isPostgresActive() ? true : 1,
        created_at: nowIso,
        updated_at: nowIso,
      },
    });

    return {
      ...bin,
      pick_sequence: Number(bin.pick_sequence || 100),
      is_active: Boolean(bin.is_active),
    } as any;
  }

  /**
   * List inventory positions per warehouse bin
   */
  static async listBinPositions(organizationId: string, warehouseId: string, binId?: string): Promise<any[]> {
    const wh = await dbQueryOne<any>(
      `SELECT id FROM warehouses WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0`,
      [warehouseId, warehouseId, organizationId]
    );
    if (!wh) throw new AppError(404, 'Warehouse not found in this organization', 'WAREHOUSE_NOT_FOUND');

    let query = `
      SELECT ibp.*, wb.bin_code, wb.bin_name, wb.zone, wb.rack, wb.shelf, wb.bin_type,
             m.name AS medicine_name, mb.batch_number, mb.expiry_date
      FROM inventory_bin_positions ibp
      JOIN warehouse_bins wb ON wb.id = ibp.bin_id
      LEFT JOIN medicines m ON m.id = ibp.medicine_id OR m._local_id = ibp.medicine_id
      LEFT JOIN medicine_batches mb ON mb.id = ibp.batch_id OR mb._local_id = ibp.batch_id
      WHERE ibp.organization_id = ? AND ibp.warehouse_id = ? AND ibp._deleted = 0
    `;
    const args: any[] = [organizationId, wh.id];
    if (binId) {
      query += ` AND (ibp.bin_id = ? OR wb._local_id = ?)`;
      args.push(binId, binId);
    }
    query += ` ORDER BY wb.pick_sequence ASC, wb.bin_code ASC`;

    const rows = await dbQuery<any>(query, args);
    return rows.map((r) => ({ ...r, quantity: Number(r.quantity || 0) }));
  }

  /**
   * Atomically adjust quantity stored in a warehouse bin
   */
  static async adjustBinStock(params: {
    organizationId: string;
    warehouseId: string;
    binId: string;
    medicineId: string;
    batchId: string;
    quantityDelta: number;
  }): Promise<any> {
    const { organizationId, warehouseId, binId, medicineId, batchId, quantityDelta } = params;
    if (!Number.isFinite(quantityDelta) || quantityDelta === 0) {
      throw new AppError(400, 'quantityDelta must be a non-zero finite number', 'INVALID_BIN_DELTA');
    }

    return await withDbTransaction(async () => {
      const bin = await dbQueryOne<any>(
        `SELECT * FROM warehouse_bins
         WHERE (id = ? OR _local_id = ?)
           AND organization_id = ?
           AND (warehouse_id = ? OR warehouse_id IN (SELECT id FROM warehouses WHERE _local_id = ? AND organization_id = ?))
           AND _deleted = 0
         LIMIT 1`,
        [binId, binId, organizationId, warehouseId, warehouseId, organizationId]
      );
      if (!bin) {
        throw new AppError(400, `Invalid warehouse bin ${binId} for warehouse ${warehouseId}`);
      }
      if (bin.is_active === false || bin.is_active === 0) {
        throw new AppError(400, `Warehouse bin ${bin.bin_code} is inactive`);
      }

      const existing = await dbQueryOne<any>(
        `SELECT * FROM inventory_bin_positions
         WHERE organization_id = ? AND warehouse_id = ? AND bin_id = ? AND medicine_id = ? AND batch_id = ? AND _deleted = 0
         ${isPostgresActive() ? 'FOR UPDATE' : ''}`,
        [organizationId, bin.warehouse_id, bin.id, medicineId, batchId]
      );

      const currentQty = Number(existing?.quantity || 0);
      const newQty = currentQty + Number(quantityDelta || 0);
      if (newQty < 0) {
        throw new AppError(409, `Insufficient bin stock in ${bin.bin_code}. Available: ${currentQty}, Delta: ${quantityDelta}`);
      }

      const nowIso = new Date().toISOString();
      if (existing) {
        await dbExecute(
          isPostgresActive()
            ? `UPDATE inventory_bin_positions SET quantity = ?, updated_at = ? WHERE id = ?`
            : `UPDATE inventory_bin_positions SET quantity = ?, updated_at = ?, _updated_at = ? WHERE id = ? OR _local_id = ?`,
          isPostgresActive()
            ? [newQty, nowIso, existing.id]
            : [newQty, nowIso, nowIso, existing.id, existing._local_id]
        );
        return { ...existing, quantity: newQty, updated_at: nowIso };
      }

      const posId = uuidv4();
      return await dbMutate({
        table: 'inventory_bin_positions',
        operation: 'INSERT',
        data: {
          id: posId,
          _local_id: posId,
          organization_id: organizationId,
          warehouse_id: bin.warehouse_id,
          bin_id: bin.id,
          medicine_id: medicineId,
          batch_id: batchId,
          quantity: newQty,
          created_at: nowIso,
          updated_at: nowIso,
        },
      });
    });
  }

  /**
   * Aggregate operational summary for a warehouse
   */
  static async getWarehouseDashboard(organizationId: string, warehouseId: string): Promise<any> {
    const wh = await dbQueryOne<any>(
      `SELECT * FROM warehouses WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0`,
      [warehouseId, warehouseId, organizationId]
    );

    if (!wh) throw new AppError(404, 'Warehouse not found');

    const inboundTransfers = await dbQuery<any>(
      `SELECT * FROM stock_transfers
       WHERE organization_id = ?
         AND (destination_location_id = ? OR destination_location_id = ?)
         AND status IN ('DISPATCHED', 'IN_TRANSIT', 'PARTIALLY_RECEIVED')
         AND _deleted = 0`,
      [organizationId, wh.id, warehouseId]
    );

    const pickQueue = await dbQuery<any>(
      `SELECT * FROM stock_transfers
       WHERE organization_id = ?
         AND (source_location_id = ? OR source_location_id = ?)
         AND status IN ('READY_TO_PICK', 'PICKING')
         AND _deleted = 0
       ORDER BY CASE priority WHEN 'CRITICAL' THEN 1 WHEN 'URGENT' THEN 2 WHEN 'HIGH' THEN 3 ELSE 4 END`,
      [organizationId, wh.id, warehouseId]
    );

    const packQueue = await dbQuery<any>(
      `SELECT * FROM stock_transfers
       WHERE organization_id = ?
         AND (source_location_id = ? OR source_location_id = ?)
         AND status = 'PICKED'
         AND _deleted = 0`,
      [organizationId, wh.id, warehouseId]
    );

    const dispatchQueue = await dbQuery<any>(
      `SELECT * FROM stock_transfers
       WHERE organization_id = ?
         AND (source_location_id = ? OR source_location_id = ?)
         AND status = 'PACKED'
         AND _deleted = 0`,
      [organizationId, wh.id, warehouseId]
    );

    const inTransitTransfers = await dbQuery<any>(
      `SELECT * FROM stock_transfers
       WHERE organization_id = ?
         AND (source_location_id = ? OR source_location_id = ? OR destination_location_id = ? OR destination_location_id = ?)
         AND status IN ('DISPATCHED', 'IN_TRANSIT')
         AND _deleted = 0`,
      [organizationId, wh.id, warehouseId, wh.id, warehouseId]
    );

    const quarantineSummary = await dbQueryOne<any>(
      `SELECT COALESCE(SUM(quantity_quarantined), 0) AS total_quarantined,
              COALESCE(SUM(quantity_recalled), 0) AS total_recalled,
              COALESCE(SUM(quantity_damaged), 0) AS total_damaged
       FROM inventory_positions
       WHERE organization_id = ? AND (warehouse_id = ? OR warehouse_id = ?) AND location_type = 'WAREHOUSE' AND _deleted = 0`,
      [organizationId, wh.id, warehouseId]
    );

    return {
      warehouseId: wh.id,
      warehouseCode: wh.warehouse_code,
      warehouseName: wh.name,
      inboundQueueCount: inboundTransfers.length,
      pickQueueCount: pickQueue.length,
      packQueueCount: packQueue.length,
      dispatchQueueCount: dispatchQueue.length,
      inTransitCount: inTransitTransfers.length,
      quarantineUnits: Number(quarantineSummary?.total_quarantined || 0),
      recalledUnits: Number(quarantineSummary?.total_recalled || 0),
      damagedUnits: Number(quarantineSummary?.total_damaged || 0),
      pickQueue,
      packQueue,
      dispatchQueue,
      inboundTransfers,
    };
  }
}
