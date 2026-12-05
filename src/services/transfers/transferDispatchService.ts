// transferDispatchService.ts — Transfer Dispatch & In-Transit Stock Movement Engine
import { dbQuery, dbQueryOne, dbExecute, dbMutate, isPostgresActive, withDbTransaction } from '../../lib/repo';
import { AppError } from '../../lib/appError';
import { v4 as uuidv4 } from 'uuid';
import { StockTransfer } from '../../domain/transferTypes';
import { InventoryPositionService } from '../inventoryPosition';
import { InventoryReservationService } from '../inventory/inventoryReservationService';
import { WarehouseOperationsService } from '../warehouse/warehouseOperationsService';
import { LocationService } from './locationService';

export class TransferDispatchService {
  /**
   * Authoritative Transfer Dispatch:
   * 1. Consumes source reservation
   * 2. Decrements source on_hand (+ source store batch quantity_remaining if applicable)
   * 3. Increments in_transit position (visible org-wide)
   * 4. Writes immutable stock_ledger entry: TRANSFER_OUT
   * 5. Destination stock remains UNCHANGED
   */
  static async dispatchTransfer(params: {
    transferId: string;
    organizationId: string;
    dispatchedBy: string;
    carrierName?: string;
    trackingReference?: string;
    estimatedArrivalAt?: string;
    idempotencyKey?: string;
    notes?: string;
  }): Promise<StockTransfer> {
    const {
      transferId,
      organizationId,
      dispatchedBy,
      carrierName,
      trackingReference,
      estimatedArrivalAt,
      idempotencyKey,
      notes,
    } = params;

    return await withDbTransaction(async () => {
      const transfer = await dbQueryOne<any>(
        `SELECT * FROM stock_transfers
         WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0
         ${isPostgresActive() ? 'FOR UPDATE' : ''}`,
        [transferId, transferId, organizationId]
      );

      if (!transfer) throw new AppError(404, `Stock transfer not found: ${transferId}`);

      if (idempotencyKey && transfer.idempotency_key === idempotencyKey && transfer.status === 'DISPATCHED') {
        return transfer;
      }

      if (
        transfer.status !== 'PACKED' &&
        transfer.status !== 'PICKED' &&
        transfer.status !== 'READY_TO_PICK' &&
        transfer.status !== 'APPROVED'
      ) {
        throw new AppError(409, `Cannot dispatch transfer in status: ${transfer.status}`);
      }

      const hasSourceAccess = await LocationService.validateUserAccess(
        dispatchedBy,
        transfer.source_location_type,
        transfer.source_location_id,
        organizationId
      );
      if (!hasSourceAccess) {
        throw new AppError(
          403,
          `Security Violation: User ${dispatchedBy} is not authorized to dispatch stock from source ${transfer.source_location_id}`
        );
      }

      const allocs = await dbQuery<any>(
        `SELECT * FROM stock_transfer_batch_allocations
         WHERE transfer_id = ? AND organization_id = ? AND _deleted = 0`,
        [transfer.id, organizationId]
      );

      if (allocs.length === 0) {
        throw new AppError(400, 'Cannot dispatch transfer with no batch allocations');
      }

      const nowIso = new Date().toISOString();
      const sourceStoreId = transfer.source_location_type === 'STORE' ? transfer.source_location_id : null;
      const sourceWarehouseId = transfer.source_location_type === 'WAREHOUSE' ? transfer.source_location_id : null;

      let totalDispatchedQuantity = 0;
      let totalValuePaise = 0;

      const isRecalled = transfer.stock_state_transferred === 'RECALLED';
      const isQuarantined = transfer.stock_state_transferred === 'QUARANTINED';
      const isDamaged = transfer.stock_state_transferred === 'DAMAGED';

      const updatedItemIds = new Set<string>();

      for (const alloc of allocs) {
        const qty = Number(alloc.quantity_picked > 0 ? alloc.quantity_picked : alloc.quantity_allocated);
        if (qty <= 0) continue;

        if (alloc.reservation_id) {
          try {
            await InventoryReservationService.consumeReservation(alloc.reservation_id, organizationId);
          } catch {
            await InventoryPositionService.updateStateQuantities({
              organizationId,
              medicineId: alloc.medicine_id,
              batchId: alloc.batch_id,
              locationType: transfer.source_location_type,
              storeId: sourceStoreId,
              warehouseId: sourceWarehouseId,
              reservedDelta: -qty,
            });
          }
        }

        await InventoryPositionService.adjustStock({
          organizationId,
          medicineId: alloc.medicine_id,
          batchId: alloc.batch_id,
          locationType: transfer.source_location_type,
          storeId: sourceStoreId,
          warehouseId: sourceWarehouseId,
          quantityDelta: -qty,
        });

        // Synchronize warehouse bin stock if dispatching from a warehouse
        if (sourceWarehouseId) {
          if (alloc.source_bin_id) {
            await WarehouseOperationsService.adjustBinStock({
              organizationId,
              warehouseId: sourceWarehouseId,
              binId: alloc.source_bin_id,
              medicineId: alloc.medicine_id,
              batchId: alloc.batch_id,
              quantityDelta: -qty,
            });
          } else {
            const binRows = await dbQuery<any>(
              `SELECT bin_id, quantity FROM inventory_bin_positions
               WHERE organization_id = ? AND warehouse_id = ? AND batch_id = ? AND quantity > 0 AND _deleted = 0
               ORDER BY quantity DESC`,
              [organizationId, sourceWarehouseId, alloc.batch_id]
            );
            let remToDeduct = qty;
            for (const br of binRows) {
              if (remToDeduct <= 0) break;
              const take = Math.min(remToDeduct, Number(br.quantity || 0));
              if (take > 0) {
                await WarehouseOperationsService.adjustBinStock({
                  organizationId,
                  warehouseId: sourceWarehouseId,
                  binId: br.bin_id,
                  medicineId: alloc.medicine_id,
                  batchId: alloc.batch_id,
                  quantityDelta: -take,
                });
                remToDeduct -= take;
              }
            }
          }
        }

        // Keep legacy medicine_batches.quantity_remaining in sync with source batch
        const storeBatch = sourceStoreId
          ? await dbQueryOne<any>(
              `SELECT * FROM medicine_batches
               WHERE organization_id = ? AND store_id = ? AND medicine_id = ? AND batch_number = ? AND _deleted = 0
               LIMIT 1${isPostgresActive() ? ' FOR UPDATE' : ''}`,
              [organizationId, sourceStoreId, alloc.medicine_id, alloc.batch_number]
            )
          : null;
        const targetBatch =
          storeBatch ||
          (await dbQueryOne<any>(
            `SELECT * FROM medicine_batches WHERE (id = ? OR _local_id = ?) AND _deleted = 0
             LIMIT 1${isPostgresActive() ? ' FOR UPDATE' : ''}`,
            [alloc.batch_id, alloc.batch_id]
          ));

        if (targetBatch) {
          if (targetBatch.store_id && targetBatch.store_id === sourceStoreId) {
            if (Number(targetBatch.quantity_remaining || 0) < qty) {
              throw new AppError(409, `Insufficient batch quantity remaining for batch ${alloc.batch_number}`);
            }
            await dbExecute(
              isPostgresActive()
                ? `UPDATE medicine_batches SET quantity_remaining = quantity_remaining - ?, updated_at = ? WHERE id = ? AND quantity_remaining >= ?`
                : `UPDATE medicine_batches SET quantity_remaining = quantity_remaining - ?, _updated_at = ? WHERE id = ? AND quantity_remaining >= ?`,
              [qty, nowIso, targetBatch.id, qty]
            );
          } else if (Number(targetBatch.quantity_remaining || 0) >= qty) {
            await dbExecute(
              isPostgresActive()
                ? `UPDATE medicine_batches SET quantity_remaining = quantity_remaining - ?, updated_at = ? WHERE id = ?`
                : `UPDATE medicine_batches SET quantity_remaining = quantity_remaining - ?, _updated_at = ? WHERE id = ?`,
              [qty, nowIso, targetBatch.id]
            );
          }
        }

        if (isRecalled) {
          await InventoryPositionService.updateStateQuantities({
            organizationId,
            medicineId: alloc.medicine_id,
            batchId: alloc.batch_id,
            locationType: transfer.source_location_type,
            storeId: sourceStoreId,
            warehouseId: sourceWarehouseId,
            recalledDelta: -qty,
          });
        } else if (isQuarantined) {
          await InventoryPositionService.updateStateQuantities({
            organizationId,
            medicineId: alloc.medicine_id,
            batchId: alloc.batch_id,
            locationType: transfer.source_location_type,
            storeId: sourceStoreId,
            warehouseId: sourceWarehouseId,
            quarantinedDelta: -qty,
          });
        } else if (isDamaged) {
          await InventoryPositionService.updateStateQuantities({
            organizationId,
            medicineId: alloc.medicine_id,
            batchId: alloc.batch_id,
            locationType: transfer.source_location_type,
            storeId: sourceStoreId,
            warehouseId: sourceWarehouseId,
            damagedDelta: -qty,
          });
        }

        await InventoryPositionService.updateStateQuantities({
          organizationId,
          medicineId: alloc.medicine_id,
          batchId: alloc.batch_id,
          locationType: transfer.source_location_type,
          storeId: sourceStoreId,
          warehouseId: sourceWarehouseId,
          inTransitDelta: qty,
        });

        const ledgerId = uuidv4();
        await dbMutate({
          table: 'stock_ledger',
          operation: 'INSERT',
          data: {
            id: ledgerId,
            _local_id: ledgerId,
            organization_id: organizationId,
            medicine_id: alloc.medicine_id,
            batch_id: alloc.batch_id,
            location_type: transfer.source_location_type,
            store_id: sourceStoreId,
            warehouse_id: sourceWarehouseId,
            movement_type: 'TRANSFER_OUT',
            quantity_delta: -qty,
            reference_id: transfer.id,
            reference_type: 'TRANSFER',
            cost_per_unit: (alloc.unit_cost_paise || 0) / 100,
            unit_cost_paise: alloc.unit_cost_paise || 0,
            notes: `Transfer Out to ${transfer.destination_name || transfer.destination_location_id} (Ref: ${transfer.transfer_number})`,
            created_by: dispatchedBy,
            created_at: nowIso,
          },
        });

        await dbMutate({
          table: 'stock_transfer_batch_allocations',
          operation: 'UPDATE',
          data: {
            _local_id: alloc._local_id || alloc.id,
            quantity_dispatched: qty,
          },
          whereScope: { organization_id: organizationId },
        });

        updatedItemIds.add(alloc.transfer_item_id);
        totalDispatchedQuantity += qty;
        totalValuePaise += qty * Number(alloc.unit_cost_paise || 0);
      }

      for (const transferItemId of updatedItemIds) {
        await dbExecute(
          `UPDATE stock_transfer_items
           SET dispatched_quantity = (
             SELECT COALESCE(SUM(quantity_dispatched), 0)
             FROM stock_transfer_batch_allocations
             WHERE transfer_item_id = ? AND _deleted = 0
           )
           WHERE id = ? AND organization_id = ?`,
          [transferItemId, transferItemId, organizationId]
        );
      }

      const updatedTransfer = await dbMutate({
        table: 'stock_transfers',
        operation: 'UPDATE',
        data: {
          _local_id: transfer._local_id || transfer.id,
          status: 'DISPATCHED',
          dispatched_by: dispatchedBy,
          dispatched_at: nowIso,
          carrier_name: carrierName || null,
          tracking_reference: trackingReference || null,
          estimated_arrival_at: estimatedArrivalAt || null,
          idempotency_key: idempotencyKey || null,
          total_quantity_dispatched: totalDispatchedQuantity,
          total_value_paise: totalValuePaise,
          notes: notes || transfer.notes,
        },
        whereScope: { organization_id: organizationId },
      });

      await dbMutate({
        table: 'transfer_events',
        operation: 'INSERT',
        data: {
          id: uuidv4(),
          transfer_id: transfer.id,
          organization_id: organizationId,
          event_type: 'DISPATCHED',
          from_status: transfer.status,
          to_status: 'DISPATCHED',
          performed_by: dispatchedBy,
          notes: `Dispatched ${totalDispatchedQuantity} units in transit. Carrier: ${carrierName || 'Internal Fleet'}`,
        },
      });

      return updatedTransfer as any;
    });
  }
}
