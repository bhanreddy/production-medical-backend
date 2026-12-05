// inventoryReservationService.ts — Enterprise Concurrency-Safe Stock Reservation Service
import { v4 as uuidv4 } from 'uuid';
import { AppError } from '../../lib/appError';
import { dbExecute, dbMutate, dbQuery, dbQueryOne, isPostgresActive, withDbTransaction } from '../../lib/repo';
import { ReservationSourceType, ReservationStatus } from '../../domain/inventoryTypes';
import { LocationType } from '../../domain/units';
import { InventoryPositionService } from '../inventoryPosition';
import { InventoryAvailabilityService } from './inventoryAvailabilityService';

export class InventoryReservationService {
  /**
   * Create concurrency-safe reservation(s), splitting across FEFO batches when single batch is insufficient.
   */
  static async createReservation(params: {
    organizationId: string;
    locationType: LocationType;
    storeId?: string | null;
    warehouseId?: string | null;
    medicineId: string;
    batchId?: string | null;
    quantity: number;
    sourceType: ReservationSourceType;
    sourceId: string;
    durationMinutes?: number;
    createdBy?: string;
  }): Promise<{ id: string; reservationIds: string[]; status: ReservationStatus; expiresAt: string }> {
    const {
      organizationId,
      locationType,
      storeId = null,
      warehouseId = null,
      medicineId,
      batchId = null,
      quantity,
      sourceType,
      sourceId,
      durationMinutes = 60,
      createdBy = 'SYSTEM',
    } = params;

    if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(durationMinutes) || durationMinutes <= 0) {
      throw new AppError(400, 'Reservation quantity and duration must be positive numbers');
    }

    return await withDbTransaction(async () => {
      await this.cleanExpiredReservations(organizationId);

      if (isPostgresActive()) {
        await dbQuery(
          `SELECT id FROM inventory_positions
           WHERE organization_id = ? AND medicine_id = ? AND location_type = ? AND _deleted = 0
           FOR UPDATE`,
          [organizationId, medicineId, locationType]
        );
      }

      const avail = await InventoryAvailabilityService.getAvailability({
        organizationId,
        medicineId,
        locationType,
        storeId,
        warehouseId,
        batchId,
      });

      if (avail.totalAvailable < quantity) {
        throw new AppError(
          400,
          `Cannot reserve ${quantity} units of '${avail.medicineName}'. Only ${avail.totalAvailable} available.`,
          'INSUFFICIENT_AVAILABLE_STOCK',
        );
      }

      const now = new Date();
      const expiresAt = new Date(now.getTime() + durationMinutes * 60 * 1000).toISOString();
      const nowIso = now.toISOString();

      const slices: Array<{ batchId: string | null; qty: number }> = [];
      if (batchId) {
        slices.push({ batchId, qty: quantity });
      } else if (avail.sellableBatches.length > 0) {
        let remaining = quantity;
        for (const sb of avail.sellableBatches) {
          if (remaining <= 0) break;
          const take = Math.min(remaining, sb.quantityAvailable);
          if (take > 0) {
            slices.push({ batchId: sb.batchId, qty: take });
            remaining -= take;
          }
        }
        if (remaining > 0) {
          throw new AppError(400, `Insufficient FEFO sellable batch stock for '${avail.medicineName}'`, 'INSUFFICIENT_AVAILABLE_STOCK');
        }
      } else {
        slices.push({ batchId: null, qty: quantity });
      }

      const reservationIds: string[] = [];

      for (const slice of slices) {
        const id = uuidv4();
        reservationIds.push(id);

        await dbMutate({
          table: 'inventory_reservations',
          operation: 'INSERT',
          data: {
            id,
            _local_id: id,
            organization_id: organizationId,
            location_type: locationType,
            store_id: storeId,
            warehouse_id: warehouseId,
            medicine_id: medicineId,
            batch_id: slice.batchId,
            quantity: slice.qty,
            source_type: sourceType,
            source_id: sourceId,
            expires_at: expiresAt,
            status: 'ACTIVE',
            created_by: createdBy,
            created_at: nowIso,
            updated_at: nowIso,
          },
        });

        if (slice.batchId) {
          await InventoryPositionService.updateStateQuantities({
            organizationId,
            medicineId,
            batchId: slice.batchId,
            locationType,
            storeId,
            warehouseId,
            reservedDelta: slice.qty,
          });
        }
      }

      return {
        id: reservationIds[0],
        reservationIds,
        status: 'ACTIVE',
        expiresAt,
      };
    });
  }

  static async consumeReservation(reservationId: string, organizationId?: string): Promise<void> {
    await withDbTransaction(async () => {
      const row = await dbQueryOne<any>(
        `SELECT * FROM inventory_reservations
         WHERE (id = ? OR _local_id = ?) ${organizationId ? 'AND organization_id = ?' : ''} AND _deleted = 0
         LIMIT 1 FOR UPDATE`,
        organizationId ? [reservationId, reservationId, organizationId] : [reservationId, reservationId],
      );

      if (!row || row.status !== 'ACTIVE') return;

      const now = new Date().toISOString();
      await dbExecute(
        `UPDATE inventory_reservations SET status = 'CONSUMED', updated_at = ? WHERE id = ?`,
        [now, row.id],
      );

      if (row.batch_id) {
        await InventoryPositionService.updateStateQuantities({
          organizationId: row.organization_id,
          medicineId: row.medicine_id,
          batchId: row.batch_id,
          locationType: row.location_type,
          storeId: row.store_id,
          warehouseId: row.warehouse_id,
          reservedDelta: -Number(row.quantity || 0),
        });
      }
    });
  }

  static async releaseReservation(reservationId: string, organizationId?: string): Promise<void> {
    await withDbTransaction(async () => {
      const row = await dbQueryOne<any>(
        `SELECT * FROM inventory_reservations
         WHERE (id = ? OR _local_id = ?) ${organizationId ? 'AND organization_id = ?' : ''} AND _deleted = 0
         LIMIT 1 FOR UPDATE`,
        organizationId ? [reservationId, reservationId, organizationId] : [reservationId, reservationId],
      );

      if (!row || row.status !== 'ACTIVE') return;

      const now = new Date().toISOString();
      await dbExecute(
        `UPDATE inventory_reservations SET status = 'RELEASED', updated_at = ? WHERE id = ?`,
        [now, row.id],
      );

      if (row.batch_id) {
        await InventoryPositionService.updateStateQuantities({
          organizationId: row.organization_id,
          medicineId: row.medicine_id,
          batchId: row.batch_id,
          locationType: row.location_type,
          storeId: row.store_id,
          warehouseId: row.warehouse_id,
          reservedDelta: -Number(row.quantity || 0),
        });
      }
    });
  }

  static async cleanExpiredReservations(organizationId: string): Promise<number> {
    const nowIso = new Date().toISOString();
    const expiredRows = await dbQuery<any>(
      `SELECT * FROM inventory_reservations
       WHERE organization_id = ? AND status = 'ACTIVE' AND expires_at < ? AND _deleted = 0`,
      [organizationId, nowIso],
    );

    for (const r of expiredRows) {
      const upd = await dbExecute(
        `UPDATE inventory_reservations SET status = 'EXPIRED', updated_at = ? WHERE id = ? AND status = 'ACTIVE'`,
        [nowIso, r.id],
      );

      if (upd.changes > 0 && r.batch_id) {
        await InventoryPositionService.updateStateQuantities({
          organizationId: r.organization_id,
          medicineId: r.medicine_id,
          batchId: r.batch_id,
          locationType: r.location_type,
          storeId: r.store_id,
          warehouseId: r.warehouse_id,
          reservedDelta: -Number(r.quantity || 0),
        });
      }
    }

    return expiredRows.length;
  }
}
