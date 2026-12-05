// transferAllocationService.ts — Concurrency-Safe FEFO Batch Allocation & Reservation Engine
import { dbQuery, dbQueryOne, dbExecute, dbMutate, isPostgresActive, joinIdOrLocal, withDbTransaction } from '../../lib/repo';
import { AppError } from '../../lib/appError';
import { v4 as uuidv4 } from 'uuid';
import { StockTransferBatchAllocation } from '../../domain/transferTypes';
import { InventoryReservationService } from '../inventory/inventoryReservationService';
import { TransferPolicyService } from './transferPolicyService';

export class TransferAllocationService {
  /**
   * Run FEFO batch allocation for an approved transfer at source location
   */
  static async allocateTransfer(params: {
    transferId: string;
    organizationId: string;
    allocatedBy: string;
    customAllocations?: Array<{
      itemId: string;
      batchId: string;
      quantity: number;
    }>;
  }): Promise<StockTransferBatchAllocation[]> {
    const { transferId, organizationId, allocatedBy, customAllocations } = params;

    return await withDbTransaction(async () => {
      const transfer = await dbQueryOne<any>(
        `SELECT * FROM stock_transfers
         WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0
         ${isPostgresActive() ? 'FOR UPDATE' : ''}`,
        [transferId, transferId, organizationId]
      );

      if (!transfer) {
        throw new AppError(404, `Stock transfer not found: ${transferId}`);
      }

      if (transfer.status !== 'APPROVED' && transfer.status !== 'ALLOCATING' && transfer.status !== 'REQUESTED') {
        throw new AppError(409, `Cannot allocate transfer in status: ${transfer.status}`);
      }

      const policy = await TransferPolicyService.getPolicy(organizationId);
      const items = await dbQuery<any>(
        `SELECT * FROM stock_transfer_items WHERE transfer_id = ? AND organization_id = ? AND _deleted = 0`,
        [transfer.id, organizationId]
      );

      if (items.length === 0) {
        throw new AppError(400, 'Transfer contains no items to allocate');
      }

      const allocations: StockTransferBatchAllocation[] = [];
      const sourceStoreId = transfer.source_location_type === 'STORE' ? transfer.source_location_id : null;
      const sourceWarehouseId = transfer.source_location_type === 'WAREHOUSE' ? transfer.source_location_id : null;
      const isRecallOrQuarantine =
        transfer.stock_state_transferred === 'RECALLED' || transfer.stock_state_transferred === 'QUARANTINED';

      await this.releaseTransferAllocations(transfer.id, organizationId);

      for (const item of items) {
        const requiredQty = Number(item.base_quantity_requested || item.requested_quantity);
        let allocatedForItem = 0;

        if (customAllocations && customAllocations.length > 0) {
          const itemCustoms = customAllocations.filter((ca) => ca.itemId === item.id || ca.itemId === item._local_id);
          for (const ca of itemCustoms) {
            if (!Number.isFinite(Number(ca.quantity)) || Number(ca.quantity) <= 0) {
              throw new AppError(400, `Allocation quantity must be positive for batch ${ca.batchId}`);
            }

            const batch = await dbQueryOne<any>(
              `SELECT mb.* FROM medicine_batches mb
               WHERE (mb.id = ? OR mb._local_id = ?)
                 AND mb.medicine_id = ?
                 AND (mb.organization_id = ? OR mb.clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0))
                 AND mb._deleted = 0
               LIMIT 1`,
              [ca.batchId, ca.batchId, item.medicine_id, organizationId, organizationId]
            );

            if (!batch) throw new AppError(404, `Batch not found: ${ca.batchId}`);

            const allocId = uuidv4();
            const unitCost = Math.round(Number(batch.purchase_price || 0) * 100) || Number(item.unit_cost_paise || 0);

            let resId: string | null = null;
            if (!isRecallOrQuarantine) {
              const res = await InventoryReservationService.createReservation({
                organizationId,
                locationType: transfer.source_location_type,
                storeId: sourceStoreId,
                warehouseId: sourceWarehouseId,
                medicineId: item.medicine_id,
                batchId: batch.id,
                quantity: ca.quantity,
                sourceType: 'TRANSFER',
                sourceId: transfer.id,
                durationMinutes: 1440,
                createdBy: allocatedBy,
              });
              resId = res.id;
            }

            const record = await dbMutate({
              table: 'stock_transfer_batch_allocations',
              operation: 'INSERT',
              data: {
                id: allocId,
                _local_id: allocId,
                transfer_id: transfer.id,
                transfer_item_id: item.id,
                organization_id: organizationId,
                medicine_id: item.medicine_id,
                batch_id: batch.id,
                batch_number: batch.batch_number,
                expiry_date: batch.expiry_date,
                unit_cost_paise: unitCost,
                mrp_paise: Math.round(Number(batch.mrp || 0) * 100),
                quantity_allocated: ca.quantity,
                reservation_id: resId,
              },
            });
            allocations.push(record as any);
            allocatedForItem += ca.quantity;
          }
        } else {
          const candidateBatches =
            transfer.source_location_type === 'STORE'
              ? await dbQuery<any>(
                  `SELECT mb.*, ip.quantity_available, ip.quantity_recalled, ip.quantity_quarantined
                   FROM medicine_batches mb
                   JOIN inventory_positions ip ON ${joinIdOrLocal('ip.batch_id', 'mb.id', 'mb._local_id')}
                   WHERE mb.medicine_id = ?
                     AND (mb.organization_id = ? OR mb.clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0))
                     AND ip.organization_id = ?
                     AND ip.store_id = ?
                     AND ip.location_type = 'STORE'
                     AND mb._deleted = 0
                     AND ip._deleted = 0
                   ORDER BY mb.expiry_date ASC
                   ${isPostgresActive() ? 'FOR UPDATE OF ip' : ''}`,
                  [item.medicine_id, organizationId, organizationId, organizationId, sourceStoreId]
                )
              : await dbQuery<any>(
                  `SELECT mb.*, ip.quantity_available, ip.quantity_recalled, ip.quantity_quarantined
                   FROM medicine_batches mb
                   JOIN inventory_positions ip ON ${joinIdOrLocal('ip.batch_id', 'mb.id', 'mb._local_id')}
                   WHERE mb.medicine_id = ?
                     AND (mb.organization_id = ? OR mb.clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0))
                     AND ip.organization_id = ?
                     AND ip.warehouse_id = ?
                     AND ip.location_type = 'WAREHOUSE'
                     AND mb._deleted = 0
                     AND ip._deleted = 0
                   ORDER BY mb.expiry_date ASC
                   ${isPostgresActive() ? 'FOR UPDATE OF ip' : ''}`,
                  [item.medicine_id, organizationId, organizationId, organizationId, sourceWarehouseId]
                );

          let needed = requiredQty;
          for (const batch of candidateBatches) {
            if (needed <= 0) break;

            let availableInBatch = Number(batch.quantity_available || 0);
            if (transfer.stock_state_transferred === 'RECALLED') {
              availableInBatch = Number(batch.quantity_recalled || batch.quantity_remaining || 0);
            } else if (transfer.stock_state_transferred === 'QUARANTINED') {
              availableInBatch = Number(batch.quantity_quarantined || batch.quantity_remaining || 0);
            }

            if (availableInBatch <= 0) continue;

            if (transfer.stock_state_transferred === 'AVAILABLE' && transfer.reason !== 'NEAR_EXPIRY') {
              const expTime = new Date(batch.expiry_date).getTime();
              const daysLeft = Math.ceil((expTime - Date.now()) / 86400000);
              if (daysLeft < policy.minShelfLifeDaysTransfer) {
                continue;
              }
            }

            const allocQty = Math.min(needed, availableInBatch);
            const allocId = uuidv4();
            const unitCost = Math.round(Number(batch.purchase_price || 0) * 100) || Number(item.unit_cost_paise || 0);

            let resId: string | null = null;
            if (transfer.stock_state_transferred === 'AVAILABLE') {
              const res = await InventoryReservationService.createReservation({
                organizationId,
                locationType: transfer.source_location_type,
                storeId: sourceStoreId,
                warehouseId: sourceWarehouseId,
                medicineId: item.medicine_id,
                batchId: batch.id,
                quantity: allocQty,
                sourceType: 'TRANSFER',
                sourceId: transfer.id,
                durationMinutes: 1440,
                createdBy: allocatedBy,
              });
              resId = res.id;
            }

            const record = await dbMutate({
              table: 'stock_transfer_batch_allocations',
              operation: 'INSERT',
              data: {
                id: allocId,
                _local_id: allocId,
                transfer_id: transfer.id,
                transfer_item_id: item.id,
                organization_id: organizationId,
                medicine_id: item.medicine_id,
                batch_id: batch.id,
                batch_number: batch.batch_number,
                expiry_date: batch.expiry_date,
                unit_cost_paise: unitCost,
                mrp_paise: Math.round(Number(batch.mrp || 0) * 100),
                quantity_allocated: allocQty,
                reservation_id: resId,
              },
            });
            allocations.push(record as any);

            allocatedForItem += allocQty;
            needed -= allocQty;
          }
        }

        await dbMutate({
          table: 'stock_transfer_items',
          operation: 'UPDATE',
          data: {
            _local_id: item._local_id || item.id,
            allocated_quantity: allocatedForItem,
          },
        });
      }

      if (allocations.length === 0) {
        throw new AppError(409, 'Insufficient eligible inventory at source location to allocate transfer');
      }

      await dbMutate({
        table: 'stock_transfers',
        operation: 'UPDATE',
        data: {
          _local_id: transfer._local_id || transfer.id,
          status: 'READY_TO_PICK',
        },
      });

      await dbMutate({
        table: 'transfer_events',
        operation: 'INSERT',
        data: {
          id: uuidv4(),
          transfer_id: transfer.id,
          organization_id: organizationId,
          event_type: 'ALLOCATED',
          from_status: transfer.status,
          to_status: 'READY_TO_PICK',
          performed_by: allocatedBy,
          notes: `Allocated ${allocations.length} batch lots`,
        },
      });

      return allocations;
    });
  }

  /**
   * Release all batch allocations and inventory reservations for a transfer
   */
  static async releaseTransferAllocations(transferId: string, organizationId: string): Promise<void> {
    await withDbTransaction(async () => {
      const existingAllocs = await dbQuery<any>(
        `SELECT * FROM stock_transfer_batch_allocations
         WHERE transfer_id = ? AND organization_id = ? AND _deleted = 0`,
        [transferId, organizationId]
      );

      for (const alloc of existingAllocs) {
        if (alloc.reservation_id) {
          try {
            await InventoryReservationService.releaseReservation(alloc.reservation_id, organizationId);
          } catch {
            // Ignore if already released or expired
          }
        }
      }

      await dbExecute(
        'DELETE FROM stock_transfer_batch_allocations WHERE transfer_id = ? AND organization_id = ?',
        [transferId, organizationId]
      );
      await dbExecute(
        'UPDATE stock_transfer_items SET allocated_quantity = 0, picked_quantity = 0 WHERE transfer_id = ? AND organization_id = ?',
        [transferId, organizationId]
      );
    });
  }
}
