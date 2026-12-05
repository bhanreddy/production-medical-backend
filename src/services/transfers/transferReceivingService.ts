// transferReceivingService.ts — Transfer Receiving, Partial Inward & Discrepancy Capture Engine
import { dbQuery, dbQueryOne, dbExecute, dbMutate, isPostgresActive, withDbTransaction } from '../../lib/repo';
import { AppError } from '../../lib/appError';
import { v4 as uuidv4 } from 'uuid';
import { StockTransfer, TransferReceipt } from '../../domain/transferTypes';
import { InventoryPositionService } from '../inventoryPosition';
import { WarehouseOperationsService } from '../warehouse/warehouseOperationsService';
import { LocationService } from './locationService';

export class TransferReceivingService {
  /**
   * Authoritative Destination Receipt:
   * 1. Validates receiver access to destination location
   * 2. Decrements in_transit quantity
   * 3. Increments destination inventory position (+ destination batch/bin tracking)
   * 4. Preserves recalled/quarantined state if transferred as such
   * 5. Writes immutable stock_ledger entry: TRANSFER_IN
   * 6. Records variances in transfer_variances table
   * 7. Updates transfer status to RECEIVED, PARTIALLY_RECEIVED, or VARIANCE_REVIEW
   */
  static async receiveTransfer(params: {
    transferId: string;
    organizationId: string;
    receivedBy: string;
    conditionStatus?: 'GOOD' | 'DAMAGED_PACKAGING' | 'TEMPERATURE_BREACH' | 'TAMPERED';
    items: Array<{
      transferItemId: string;
      batchAllocationId: string;
      medicineId: string;
      batchId: string;
      quantityAccepted: number;
      quantityDamaged?: number;
      quantityShort?: number;
      quantityExcess?: number;
      quantityRejected?: number;
      destinationBinId?: string;
      damageNotes?: string;
    }>;
    idempotencyKey?: string;
    notes?: string;
  }): Promise<{ transfer: StockTransfer; receipt: TransferReceipt }> {
    const {
      transferId,
      organizationId,
      receivedBy,
      conditionStatus = 'GOOD',
      items,
      idempotencyKey,
      notes,
    } = params;

    if (!items || items.length === 0) {
      throw new AppError(400, 'Receipt must contain at least one item line');
    }

    return await withDbTransaction(async () => {
      const transfer = await dbQueryOne<any>(
        `SELECT * FROM stock_transfers
         WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0
         ${isPostgresActive() ? 'FOR UPDATE' : ''}`,
        [transferId, transferId, organizationId]
      );

      if (!transfer) throw new AppError(404, `Stock transfer not found: ${transferId}`);

      const hasDestAccess = await LocationService.validateUserAccess(
        receivedBy,
        transfer.destination_location_type,
        transfer.destination_location_id,
        organizationId
      );
      if (!hasDestAccess) {
        throw new AppError(
          403,
          `Security Violation: User ${receivedBy} is not authorized to receive stock at destination ${transfer.destination_location_id}`
        );
      }

      if (
        transfer.status !== 'DISPATCHED' &&
        transfer.status !== 'IN_TRANSIT' &&
        transfer.status !== 'PARTIALLY_RECEIVED'
      ) {
        throw new AppError(409, `Cannot receive transfer in status: ${transfer.status}`);
      }

      if (idempotencyKey) {
        const existingReceipt = await dbQueryOne<any>(
          `SELECT * FROM transfer_receipts
           WHERE idempotency_key = ? AND transfer_id = ? AND organization_id = ? AND _deleted = 0`,
          [idempotencyKey, transfer.id, organizationId]
        );
        if (existingReceipt) {
          return { transfer, receipt: existingReceipt };
        }
      }

      const nowIso = new Date().toISOString();
      const receiptId = uuidv4();
      const existingReceiptCount = await dbQueryOne<any>(
        'SELECT COUNT(*) as cnt FROM transfer_receipts WHERE transfer_id = ? AND organization_id = ? AND _deleted = 0',
        [transfer.id, organizationId]
      );
      const receiptNum = `${transfer.transfer_number}/REC-${String(Number(existingReceiptCount?.cnt || 0) + 1).padStart(2, '0')}`;

      const receipt = await dbMutate({
        table: 'transfer_receipts',
        operation: 'INSERT',
        data: {
          id: receiptId,
          _local_id: receiptId,
          transfer_id: transfer.id,
          organization_id: organizationId,
          receipt_number: receiptNum,
          received_by: receivedBy,
          received_at: nowIso,
          status: 'COMPLETED',
          condition_status: conditionStatus,
          idempotency_key: idempotencyKey || null,
          notes: notes || null,
        },
      });

      const sourceStoreId = transfer.source_location_type === 'STORE' ? transfer.source_location_id : null;
      const sourceWarehouseId = transfer.source_location_type === 'WAREHOUSE' ? transfer.source_location_id : null;
      const destStoreId = transfer.destination_location_type === 'STORE' ? transfer.destination_location_id : null;
      const destWarehouseId = transfer.destination_location_type === 'WAREHOUSE' ? transfer.destination_location_id : null;

      let hasVariance = false;
      let totalAcceptedThisReceipt = 0;
      let totalDamagedThisReceipt = 0;

      const isRecalled = transfer.stock_state_transferred === 'RECALLED';
      const isQuarantined = transfer.stock_state_transferred === 'QUARANTINED';

      for (const item of items) {
        const acceptedQty = Number(item.quantityAccepted || 0);
        const damagedQty = Number(item.quantityDamaged || 0);
        const shortQty = Number(item.quantityShort || 0);
        const excessQty = Number(item.quantityExcess || 0);
        const rejectedQty = Number(item.quantityRejected || 0);

        if (acceptedQty < 0 || damagedQty < 0 || shortQty < 0 || excessQty < 0 || rejectedQty < 0) {
          throw new AppError(400, 'Receipt quantities cannot be negative');
        }

        const alloc = await dbQueryOne<any>(
          `SELECT * FROM stock_transfer_batch_allocations
           WHERE (id = ? OR _local_id = ?) AND transfer_id = ? AND organization_id = ? AND _deleted = 0`,
          [item.batchAllocationId, item.batchAllocationId, transfer.id, organizationId]
        );

        const dispatchedQty = alloc
          ? Number(alloc.quantity_dispatched || alloc.quantity_picked || alloc.quantity_allocated)
          : 0;

        if (alloc && dispatchedQty > 0) {
          const alreadyAccounted =
            Number(alloc.quantity_received || 0) +
            Number(alloc.quantity_damaged || 0) +
            Number(alloc.quantity_short || 0);
          const remainingDispatched = Math.max(0, dispatchedQty - alreadyAccounted);
          const accountedNow = acceptedQty + damagedQty + shortQty + rejectedQty;
          if (excessQty === 0 && accountedNow > remainingDispatched) {
            throw new AppError(
              409,
              `Cumulative receipt (${alreadyAccounted + accountedNow}) exceeds dispatched quantity (${dispatchedQty}) without quantityExcess`,
              'RECEIPT_EXCEEDS_DISPATCHED'
            );
          }
        }

        // Determine destination batch row (keep shared warehouse lot on null store_id; upsert store/warehouse isolated batch)
        let destBatchId = item.batchId;
        const srcBatch = await dbQueryOne<any>(
          `SELECT * FROM medicine_batches WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1`,
          [item.batchId, item.batchId]
        );

        if (acceptedQty > 0 && !isRecalled && !isQuarantined && srcBatch) {
          if (destStoreId) {
            const existingDestBatch = await dbQueryOne<any>(
              `SELECT * FROM medicine_batches
               WHERE organization_id = ? AND store_id = ? AND medicine_id = ? AND batch_number = ? AND _deleted = 0
               LIMIT 1${isPostgresActive() ? ' FOR UPDATE' : ''}`,
              [organizationId, destStoreId, item.medicineId, srcBatch.batch_number]
            );

            if (existingDestBatch) {
              destBatchId = existingDestBatch.id;
              await dbExecute(
                isPostgresActive()
                  ? `UPDATE medicine_batches SET quantity_remaining = quantity_remaining + ?, quantity_in = quantity_in + ?, updated_at = ? WHERE id = ?`
                  : `UPDATE medicine_batches SET quantity_remaining = quantity_remaining + ?, quantity_in = quantity_in + ?, _updated_at = ? WHERE id = ?`,
                [acceptedQty, acceptedQty, nowIso, existingDestBatch.id]
              );
            } else if (srcBatch.store_id && srcBatch.store_id !== destStoreId) {
              const storeRow = await dbQueryOne<any>(
                `SELECT clinic_id FROM stores WHERE id = ? AND organization_id = ? LIMIT 1`,
                [destStoreId, organizationId]
              );
              const fallbackClinic = !storeRow?.clinic_id && !srcBatch.clinic_id
                ? await dbQueryOne<any>(`SELECT id FROM clinics WHERE organization_id = ? AND _deleted = 0 LIMIT 1`, [organizationId])
                : null;
              const resolvedClinicId = storeRow?.clinic_id || srcBatch.clinic_id || fallbackClinic?.id || null;

              if (!isPostgresActive() || resolvedClinicId) {
                const newBatchId = uuidv4();
                await dbMutate({
                  table: 'medicine_batches',
                  operation: 'INSERT',
                  data: {
                    id: newBatchId,
                    _local_id: newBatchId,
                    organization_id: organizationId,
                    store_id: destStoreId,
                    ...(resolvedClinicId ? { clinic_id: resolvedClinicId } : {}),
                    medicine_id: item.medicineId,
                    batch_number: srcBatch.batch_number,
                    expiry_date: srcBatch.expiry_date,
                    quantity_in: acceptedQty,
                    quantity_remaining: acceptedQty,
                    purchase_price: srcBatch.purchase_price,
                    mrp: srcBatch.mrp,
                    ...(isPostgresActive() ? { updated_at: nowIso } : {}),
                  },
                });
                destBatchId = newBatchId;
              }
            } else if (!srcBatch.store_id) {
              await dbExecute(
                isPostgresActive()
                  ? `UPDATE medicine_batches SET quantity_remaining = quantity_remaining + ?, updated_at = ? WHERE id = ?`
                  : `UPDATE medicine_batches SET quantity_remaining = quantity_remaining + ?, _updated_at = ? WHERE id = ?`,
                [acceptedQty, nowIso, srcBatch.id]
              );
            }
          } else if (destWarehouseId) {
            if (!srcBatch.store_id) {
              await dbExecute(
                isPostgresActive()
                  ? `UPDATE medicine_batches SET quantity_remaining = quantity_remaining + ?, updated_at = ? WHERE id = ?`
                  : `UPDATE medicine_batches SET quantity_remaining = quantity_remaining + ?, _updated_at = ? WHERE id = ?`,
                [acceptedQty, nowIso, srcBatch.id]
              );
            } else {
              const existingWhBatch = await dbQueryOne<any>(
                `SELECT * FROM medicine_batches
                 WHERE organization_id = ? AND store_id IS NULL AND medicine_id = ? AND batch_number = ? AND _deleted = 0
                 LIMIT 1${isPostgresActive() ? ' FOR UPDATE' : ''}`,
                [organizationId, item.medicineId, srcBatch.batch_number]
              );
              if (existingWhBatch) {
                destBatchId = existingWhBatch.id;
                await dbExecute(
                  isPostgresActive()
                    ? `UPDATE medicine_batches SET quantity_remaining = quantity_remaining + ?, quantity_in = quantity_in + ?, updated_at = ? WHERE id = ?`
                    : `UPDATE medicine_batches SET quantity_remaining = quantity_remaining + ?, quantity_in = quantity_in + ?, _updated_at = ? WHERE id = ?`,
                  [acceptedQty, acceptedQty, nowIso, existingWhBatch.id]
                );
              } else {
                const fallbackClinic = !srcBatch.clinic_id
                  ? await dbQueryOne<any>(`SELECT id FROM clinics WHERE organization_id = ? AND _deleted = 0 LIMIT 1`, [organizationId])
                  : null;
                const resolvedClinicId = srcBatch.clinic_id || fallbackClinic?.id || null;
                if (!isPostgresActive() || resolvedClinicId) {
                  const newWhBatchId = uuidv4();
                  await dbMutate({
                    table: 'medicine_batches',
                    operation: 'INSERT',
                    data: {
                      id: newWhBatchId,
                      _local_id: newWhBatchId,
                      organization_id: organizationId,
                      store_id: null,
                      ...(resolvedClinicId ? { clinic_id: resolvedClinicId } : {}),
                      medicine_id: item.medicineId,
                      batch_number: srcBatch.batch_number,
                      expiry_date: srcBatch.expiry_date,
                      quantity_in: acceptedQty,
                      quantity_remaining: acceptedQty,
                      purchase_price: srcBatch.purchase_price,
                      mrp: srcBatch.mrp,
                      ...(isPostgresActive() ? { updated_at: nowIso } : {}),
                    },
                  });
                  destBatchId = newWhBatchId;
                }
              }
            }
          }
        }

        await dbMutate({
          table: 'transfer_receipt_items',
          operation: 'INSERT',
          data: {
            id: uuidv4(),
            receipt_id: receiptId,
            transfer_id: transfer.id,
            transfer_item_id: item.transferItemId,
            batch_allocation_id: item.batchAllocationId,
            medicine_id: item.medicineId,
            batch_id: destBatchId,
            quantity_dispatched: dispatchedQty,
            quantity_accepted: acceptedQty,
            quantity_damaged: damagedQty,
            quantity_short: shortQty,
            quantity_excess: excessQty,
            quantity_rejected: rejectedQty,
            destination_bin_id: item.destinationBinId || null,
            damage_notes: item.damageNotes || null,
          },
        });

        const transitClearQty = acceptedQty + damagedQty + shortQty + rejectedQty;
        if (transitClearQty > 0) {
          await InventoryPositionService.updateStateQuantities({
            organizationId,
            medicineId: item.medicineId,
            batchId: item.batchId,
            locationType: transfer.source_location_type,
            storeId: sourceStoreId,
            warehouseId: sourceWarehouseId,
            inTransitDelta: -transitClearQty,
          });
        }

        const destPhysicalInward = acceptedQty + damagedQty;
        if (destPhysicalInward > 0) {
          await InventoryPositionService.adjustStock({
            organizationId,
            medicineId: item.medicineId,
            batchId: destBatchId,
            locationType: transfer.destination_location_type,
            storeId: destStoreId,
            warehouseId: destWarehouseId,
            quantityDelta: destPhysicalInward,
          });

          if (isRecalled) {
            await InventoryPositionService.updateStateQuantities({
              organizationId,
              medicineId: item.medicineId,
              batchId: destBatchId,
              locationType: transfer.destination_location_type,
              storeId: destStoreId,
              warehouseId: destWarehouseId,
              recalledDelta: destPhysicalInward,
            });
          } else if (isQuarantined) {
            await InventoryPositionService.updateStateQuantities({
              organizationId,
              medicineId: item.medicineId,
              batchId: destBatchId,
              locationType: transfer.destination_location_type,
              storeId: destStoreId,
              warehouseId: destWarehouseId,
              quarantinedDelta: destPhysicalInward,
            });
          } else if (damagedQty > 0) {
            await InventoryPositionService.updateStateQuantities({
              organizationId,
              medicineId: item.medicineId,
              batchId: destBatchId,
              locationType: transfer.destination_location_type,
              storeId: destStoreId,
              warehouseId: destWarehouseId,
              damagedDelta: damagedQty,
            });
          }

          if (item.destinationBinId && acceptedQty > 0) {
            if (transfer.destination_location_type !== 'WAREHOUSE' || !destWarehouseId) {
              throw new AppError(400, 'destinationBinId can only be used when receiving into a WAREHOUSE');
            }
            await WarehouseOperationsService.adjustBinStock({
              organizationId,
              warehouseId: destWarehouseId,
              binId: item.destinationBinId,
              medicineId: item.medicineId,
              batchId: destBatchId,
              quantityDelta: acceptedQty,
            });
          }

          const ledgerId = uuidv4();
          await dbMutate({
            table: 'stock_ledger',
            operation: 'INSERT',
            data: {
              id: ledgerId,
              _local_id: ledgerId,
              organization_id: organizationId,
              medicine_id: item.medicineId,
              batch_id: destBatchId,
              location_type: transfer.destination_location_type,
              store_id: destStoreId,
              warehouse_id: destWarehouseId,
              movement_type: 'TRANSFER_IN',
              quantity_delta: destPhysicalInward,
              reference_id: transfer.id,
              reference_type: 'TRANSFER',
              cost_per_unit: (alloc?.unit_cost_paise || 0) / 100,
              unit_cost_paise: alloc?.unit_cost_paise || 0,
              notes: `Transfer In from ${transfer.source_name || transfer.source_location_id} (Ref: ${transfer.transfer_number})`,
              created_by: receivedBy,
              created_at: nowIso,
            },
          });
        }

        const unitCost = Number(alloc?.unit_cost_paise || 0);

        if (shortQty > 0) {
          hasVariance = true;
          const varId = uuidv4();
          await dbMutate({
            table: 'transfer_variances',
            operation: 'INSERT',
            data: {
              id: varId,
              _local_id: varId,
              transfer_id: transfer.id,
              receipt_id: receiptId,
              organization_id: organizationId,
              medicine_id: item.medicineId,
              batch_id: item.batchId,
              variance_type: 'SHORT',
              expected_quantity: dispatchedQty,
              actual_quantity: acceptedQty + damagedQty,
              variance_quantity: -shortQty,
              unit_cost_paise: unitCost,
              variance_value_paise: shortQty * unitCost,
              status: 'REPORTED',
              reported_by: receivedBy,
              reported_at: nowIso,
            },
          });

          await dbMutate({
            table: 'stock_ledger',
            operation: 'INSERT',
            data: {
              id: uuidv4(),
              organization_id: organizationId,
              medicine_id: item.medicineId,
              batch_id: item.batchId,
              location_type: transfer.destination_location_type,
              store_id: destStoreId,
              warehouse_id: destWarehouseId,
              movement_type: 'TRANSFER_SHORTAGE',
              quantity_delta: 0,
              reference_id: transfer.id,
              reference_type: 'TRANSFER',
              cost_per_unit: unitCost / 100,
              unit_cost_paise: unitCost,
              notes: `In-Transit Shortage of ${shortQty} units on ${transfer.transfer_number}`,
              created_by: receivedBy,
              created_at: nowIso,
            },
          });
        }

        if (damagedQty > 0) {
          hasVariance = true;
          const varId = uuidv4();
          await dbMutate({
            table: 'transfer_variances',
            operation: 'INSERT',
            data: {
              id: varId,
              _local_id: varId,
              transfer_id: transfer.id,
              receipt_id: receiptId,
              organization_id: organizationId,
              medicine_id: item.medicineId,
              batch_id: destBatchId,
              variance_type: 'DAMAGED',
              expected_quantity: dispatchedQty,
              actual_quantity: acceptedQty,
              variance_quantity: damagedQty,
              unit_cost_paise: unitCost,
              variance_value_paise: damagedQty * unitCost,
              status: 'REPORTED',
              reported_by: receivedBy,
              reported_at: nowIso,
            },
          });
        }

        if (excessQty > 0) {
          hasVariance = true;
          const varId = uuidv4();
          await dbMutate({
            table: 'transfer_variances',
            operation: 'INSERT',
            data: {
              id: varId,
              _local_id: varId,
              transfer_id: transfer.id,
              receipt_id: receiptId,
              organization_id: organizationId,
              medicine_id: item.medicineId,
              batch_id: destBatchId,
              variance_type: 'EXCESS',
              expected_quantity: dispatchedQty,
              actual_quantity: acceptedQty + excessQty,
              variance_quantity: excessQty,
              unit_cost_paise: unitCost,
              variance_value_paise: excessQty * unitCost,
              status: 'REPORTED',
              reported_by: receivedBy,
              reported_at: nowIso,
            },
          });
        }

        if (alloc) {
          await dbMutate({
            table: 'stock_transfer_batch_allocations',
            operation: 'UPDATE',
            data: {
              _local_id: alloc._local_id || alloc.id,
              quantity_received: Number(alloc.quantity_received || 0) + acceptedQty,
              quantity_damaged: Number(alloc.quantity_damaged || 0) + damagedQty,
              quantity_short: Number(alloc.quantity_short || 0) + shortQty,
              quantity_excess: Number(alloc.quantity_excess || 0) + excessQty,
            },
          });
        }

        totalAcceptedThisReceipt += acceptedQty;
        totalDamagedThisReceipt += damagedQty;
      }

      const allReceiptItems = await dbQuery<any>(
        `SELECT transfer_item_id, SUM(quantity_accepted) as acc, SUM(quantity_damaged) as dam, SUM(quantity_short) as sho
         FROM transfer_receipt_items
         WHERE transfer_id = ? AND _deleted = 0
         GROUP BY transfer_item_id`,
        [transfer.id]
      );

      for (const ri of allReceiptItems) {
        await dbMutate({
          table: 'stock_transfer_items',
          operation: 'UPDATE',
          data: {
            _local_id: ri.transfer_item_id,
            received_quantity: Number(ri.acc || 0),
            damaged_quantity: Number(ri.dam || 0),
            short_quantity: Number(ri.sho || 0),
          },
        });
      }

      const totalDispatched = Number(transfer.total_quantity_dispatched || transfer.total_quantity_requested);
      const cumulativeReceived = Number(transfer.total_quantity_received || 0) + totalAcceptedThisReceipt + totalDamagedThisReceipt;

      let nextStatus = 'RECEIVED';
      if (hasVariance) {
        nextStatus = 'VARIANCE_REVIEW';
      } else if (cumulativeReceived < totalDispatched) {
        nextStatus = 'PARTIALLY_RECEIVED';
      }

      const updatedTransfer = await dbMutate({
        table: 'stock_transfers',
        operation: 'UPDATE',
        data: {
          _local_id: transfer._local_id || transfer.id,
          status: nextStatus,
          total_quantity_received: cumulativeReceived,
          received_by: receivedBy,
          received_at: nowIso,
          completed_at: nextStatus === 'RECEIVED' ? nowIso : null,
        },
      });

      await dbMutate({
        table: 'transfer_events',
        operation: 'INSERT',
        data: {
          id: uuidv4(),
          transfer_id: transfer.id,
          organization_id: organizationId,
          event_type: nextStatus === 'PARTIALLY_RECEIVED' ? 'PARTIAL_RECEIPT' : 'RECEIVED',
          from_status: transfer.status,
          to_status: nextStatus,
          performed_by: receivedBy,
          notes: `Received ${totalAcceptedThisReceipt} accepted, ${totalDamagedThisReceipt} damaged. Status: ${nextStatus}`,
        },
      });

      return { transfer: updatedTransfer as any, receipt: receipt as any };
    });
  }
}
