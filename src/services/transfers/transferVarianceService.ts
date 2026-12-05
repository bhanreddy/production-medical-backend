// transferVarianceService.ts — Transfer Discrepancy Investigation & Compensating Adjustment Engine
import { dbExecute, dbQuery, dbQueryOne, dbMutate, isPostgresActive, withDbTransaction } from '../../lib/repo';
import { AppError } from '../../lib/appError';
import { v4 as uuidv4 } from 'uuid';
import { TransferVariance, TransferVarianceResolution } from '../../domain/transferTypes';
import { InventoryPositionService } from '../inventoryPosition';

const VARIANCE_AUTHORITY_ROLES = new Set([
  'OWNER',
  'ADMIN',
  'SUPER_ADMIN',
  'HQ_PROCUREMENT',
  'REGIONAL_MANAGER',
  'STORE_MANAGER',
]);

export class TransferVarianceService {
  /**
   * List all variances for an organization or specific transfer
   */
  static async listVariances(params: {
    organizationId: string;
    transferId?: string;
    status?: string;
  }): Promise<TransferVariance[]> {
    const { organizationId, transferId, status } = params;
    let query = `SELECT tv.*, m.name as medicine_name, mb.batch_number, mb.expiry_date
                 FROM transfer_variances tv
                 JOIN medicines m ON m.id = tv.medicine_id OR m._local_id = tv.medicine_id
                 JOIN medicine_batches mb ON mb.id = tv.batch_id OR mb._local_id = tv.batch_id
                 WHERE tv.organization_id = ? AND tv._deleted = 0`;
    const args: any[] = [organizationId];

    if (transferId) {
      query += ` AND tv.transfer_id = ?`;
      args.push(transferId);
    }
    if (status) {
      query += ` AND tv.status = ?`;
      args.push(status);
    }

    query += ` ORDER BY tv.created_at DESC`;
    const rows = await dbQuery<any>(query, args);
    return rows.map((r) => ({
      ...r,
      expected_quantity: Number(r.expected_quantity),
      actual_quantity: Number(r.actual_quantity),
      variance_quantity: Number(r.variance_quantity),
      unit_cost_paise: Number(r.unit_cost_paise),
      variance_value_paise: Number(r.variance_value_paise),
    }));
  }

  /**
   * Resolve a variance case with supervisor authorization and compensating ledger movements
   */
  static async resolveVariance(params: {
    varianceId: string;
    organizationId: string;
    resolution: TransferVarianceResolution;
    resolutionNotes: string;
    resolvedBy: string;
    userRole?: string;
  }): Promise<TransferVariance> {
    const { varianceId, organizationId, resolution, resolutionNotes, resolvedBy, userRole } = params;

    return await withDbTransaction(async () => {
      const variance = await dbQueryOne<any>(
        `SELECT * FROM transfer_variances
         WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0
         ${isPostgresActive() ? 'FOR UPDATE' : ''}`,
        [varianceId, varianceId, organizationId]
      );

      if (!variance) throw new AppError(404, `Variance not found: ${varianceId}`);
      if (variance.status === 'RESOLVED') {
        throw new AppError(409, 'Variance has already been resolved');
      }

      // Role validation
      let effectiveRole = (userRole || '').toUpperCase();
      if (!effectiveRole && resolvedBy) {
        const uoa = await dbQueryOne<any>(
          `SELECT role FROM user_organization_access
           WHERE user_id = ? AND organization_id = ? AND is_active = 1 AND _deleted = 0 LIMIT 1`,
          [resolvedBy, organizationId]
        );
        if (uoa?.role) effectiveRole = String(uoa.role).toUpperCase();
      }
      if (!VARIANCE_AUTHORITY_ROLES.has(effectiveRole)) {
        throw new AppError(
          403,
          `Role ${effectiveRole || 'UNKNOWN'} is not authorized to resolve transfer variances`
        );
      }

      const transfer = await dbQueryOne<any>(
        `SELECT * FROM stock_transfers WHERE id = ? AND organization_id = ? AND _deleted = 0
         ${isPostgresActive() ? 'FOR UPDATE' : ''}`,
        [variance.transfer_id, organizationId]
      );

      const nowIso = new Date().toISOString();
      const srcLocationType = transfer?.source_location_type || 'WAREHOUSE';
      const srcStoreId = transfer?.source_location_type === 'STORE' ? transfer?.source_location_id : null;
      const srcWarehouseId = transfer?.source_location_type === 'WAREHOUSE' ? transfer?.source_location_id : null;
      const destLocationType = transfer?.destination_location_type || 'STORE';
      const destStoreId = transfer?.destination_location_type === 'STORE' ? transfer?.destination_location_id : null;
      const destWarehouseId = transfer?.destination_location_type === 'WAREHOUSE' ? transfer?.destination_location_id : null;
      const absQty = Math.abs(Number(variance.variance_quantity || 0));
      const unitCostPaise = Number(variance.unit_cost_paise || 0);

      const allowedResolutions = new Set([
        'ACCEPT_VARIANCE',
        'SOURCE_CORRECTION',
        'DESTINATION_CORRECTION',
        'STOCK_ADJUSTMENT',
        'RETURN_TO_SOURCE',
      ]);
      if (!allowedResolutions.has(resolution)) {
        throw new AppError(
          400,
          `Variance resolution '${resolution}' does not resolve stock discrepancy; use ACCEPT_VARIANCE, STOCK_ADJUSTMENT, SOURCE_CORRECTION, DESTINATION_CORRECTION, or RETURN_TO_SOURCE`,
          'INVALID_VARIANCE_RESOLUTION'
        );
      }

      if (variance.variance_type === 'EXCESS') {
        if (resolution === 'STOCK_ADJUSTMENT' || resolution === 'DESTINATION_CORRECTION' || resolution === 'ACCEPT_VARIANCE') {
          await InventoryPositionService.adjustStock({
            organizationId,
            medicineId: variance.medicine_id,
            batchId: variance.batch_id,
            locationType: destLocationType,
            storeId: destStoreId,
            warehouseId: destWarehouseId,
            quantityDelta: absQty,
          });
          await dbExecute(
            isPostgresActive()
              ? 'UPDATE medicine_batches SET quantity_remaining = COALESCE(quantity_remaining, 0) + ?, updated_at = ? WHERE (id = ? OR _local_id = ?) AND organization_id = ?'
              : 'UPDATE medicine_batches SET quantity_remaining = COALESCE(quantity_remaining, 0) + ?, _updated_at = ? WHERE (id = ? OR _local_id = ?) AND organization_id = ?',
            [absQty, nowIso, variance.batch_id, variance.batch_id, organizationId]
          );

          await dbMutate({
            table: 'stock_ledger',
            operation: 'INSERT',
            data: {
              id: uuidv4(),
              organization_id: organizationId,
              medicine_id: variance.medicine_id,
              batch_id: variance.batch_id,
              location_type: destLocationType,
              store_id: destStoreId,
              warehouse_id: destWarehouseId,
              movement_type: 'TRANSFER_EXCESS_ADJUSTMENT',
              quantity_delta: absQty,
              reference_id: transfer?.id,
              reference_type: 'TRANSFER',
              cost_per_unit: unitCostPaise / 100,
              unit_cost_paise: unitCostPaise,
              notes: `Excess adjustment approved: ${resolutionNotes}`,
              created_by: resolvedBy,
              created_at: nowIso,
            },
          });
        } else if (resolution === 'SOURCE_CORRECTION' || resolution === 'RETURN_TO_SOURCE') {
          await InventoryPositionService.adjustStock({
            organizationId,
            medicineId: variance.medicine_id,
            batchId: variance.batch_id,
            locationType: srcLocationType,
            storeId: srcStoreId,
            warehouseId: srcWarehouseId,
            quantityDelta: resolution === 'RETURN_TO_SOURCE' ? absQty : -absQty,
          });
          await dbMutate({
            table: 'stock_ledger',
            operation: 'INSERT',
            data: {
              id: uuidv4(),
              organization_id: organizationId,
              medicine_id: variance.medicine_id,
              batch_id: variance.batch_id,
              location_type: srcLocationType,
              store_id: srcStoreId,
              warehouse_id: srcWarehouseId,
              movement_type: 'TRANSFER_EXCESS_ADJUSTMENT',
              quantity_delta: resolution === 'RETURN_TO_SOURCE' ? absQty : -absQty,
              reference_id: transfer?.id,
              reference_type: 'TRANSFER',
              cost_per_unit: unitCostPaise / 100,
              unit_cost_paise: unitCostPaise,
              notes: `Excess ${resolution} applied: ${resolutionNotes}`,
              created_by: resolvedBy,
              created_at: nowIso,
            },
          });
        }
      } else if (variance.variance_type === 'SHORT') {
        if (resolution === 'SOURCE_CORRECTION' || resolution === 'RETURN_TO_SOURCE') {
          // Units were never picked/shipped: restore to source location
          await InventoryPositionService.adjustStock({
            organizationId,
            medicineId: variance.medicine_id,
            batchId: variance.batch_id,
            locationType: srcLocationType,
            storeId: srcStoreId,
            warehouseId: srcWarehouseId,
            quantityDelta: absQty,
          });
          await dbExecute(
            isPostgresActive()
              ? 'UPDATE medicine_batches SET quantity_remaining = COALESCE(quantity_remaining, 0) + ?, updated_at = ? WHERE (id = ? OR _local_id = ?) AND organization_id = ?'
              : 'UPDATE medicine_batches SET quantity_remaining = COALESCE(quantity_remaining, 0) + ?, _updated_at = ? WHERE (id = ? OR _local_id = ?) AND organization_id = ?',
            [absQty, nowIso, variance.batch_id, variance.batch_id, organizationId]
          );
          await dbMutate({
            table: 'stock_ledger',
            operation: 'INSERT',
            data: {
              id: uuidv4(),
              organization_id: organizationId,
              medicine_id: variance.medicine_id,
              batch_id: variance.batch_id,
              location_type: srcLocationType,
              store_id: srcStoreId,
              warehouse_id: srcWarehouseId,
              movement_type: 'TRANSFER_SHORTAGE_REVERSAL',
              quantity_delta: absQty,
              reference_id: transfer?.id,
              reference_type: 'TRANSFER',
              cost_per_unit: unitCostPaise / 100,
              unit_cost_paise: unitCostPaise,
              notes: `Source correction for short dispatch: ${resolutionNotes}`,
              created_by: resolvedBy,
              created_at: nowIso,
            },
          });
        } else if (resolution === 'DESTINATION_CORRECTION') {
          // Miscount at destination: found units physically present
          await InventoryPositionService.adjustStock({
            organizationId,
            medicineId: variance.medicine_id,
            batchId: variance.batch_id,
            locationType: destLocationType,
            storeId: destStoreId,
            warehouseId: destWarehouseId,
            quantityDelta: absQty,
          });
          await dbExecute(
            isPostgresActive()
              ? 'UPDATE medicine_batches SET quantity_remaining = COALESCE(quantity_remaining, 0) + ?, updated_at = ? WHERE (id = ? OR _local_id = ?) AND organization_id = ?'
              : 'UPDATE medicine_batches SET quantity_remaining = COALESCE(quantity_remaining, 0) + ?, _updated_at = ? WHERE (id = ? OR _local_id = ?) AND organization_id = ?',
            [absQty, nowIso, variance.batch_id, variance.batch_id, organizationId]
          );
          await dbMutate({
            table: 'stock_ledger',
            operation: 'INSERT',
            data: {
              id: uuidv4(),
              organization_id: organizationId,
              medicine_id: variance.medicine_id,
              batch_id: variance.batch_id,
              location_type: destLocationType,
              store_id: destStoreId,
              warehouse_id: destWarehouseId,
              movement_type: 'TRANSFER_IN',
              quantity_delta: absQty,
              reference_id: transfer?.id,
              reference_type: 'TRANSFER',
              cost_per_unit: unitCostPaise / 100,
              unit_cost_paise: unitCostPaise,
              notes: `Destination count correction (shortage found): ${resolutionNotes}`,
              created_by: resolvedBy,
              created_at: nowIso,
            },
          });
        } else if (resolution === 'STOCK_ADJUSTMENT' || resolution === 'ACCEPT_VARIANCE') {
          // Confirm loss write-off audit trace (in_transit already cleared at receipt)
          await dbMutate({
            table: 'stock_ledger',
            operation: 'INSERT',
            data: {
              id: uuidv4(),
              organization_id: organizationId,
              medicine_id: variance.medicine_id,
              batch_id: variance.batch_id,
              location_type: destLocationType,
              store_id: destStoreId,
              warehouse_id: destWarehouseId,
              movement_type: 'TRANSFER_SHORTAGE_WRITEOFF',
              quantity_delta: 0,
              reference_id: transfer?.id,
              reference_type: 'TRANSFER',
              cost_per_unit: unitCostPaise / 100,
              unit_cost_paise: unitCostPaise,
              notes: `Shortage write-off confirmed (${absQty} units): ${resolutionNotes}`,
              created_by: resolvedBy,
              created_at: nowIso,
            },
          });
        }
      } else if (variance.variance_type === 'DAMAGED') {
        if (resolution === 'STOCK_ADJUSTMENT' || resolution === 'ACCEPT_VARIANCE') {
          // Dispose/write off damaged units from destination damaged sub-state and on-hand
          await InventoryPositionService.updateStateQuantities({
            organizationId,
            medicineId: variance.medicine_id,
            batchId: variance.batch_id,
            locationType: destLocationType,
            storeId: destStoreId,
            warehouseId: destWarehouseId,
            damagedDelta: -absQty,
          });
          await InventoryPositionService.adjustStock({
            organizationId,
            medicineId: variance.medicine_id,
            batchId: variance.batch_id,
            locationType: destLocationType,
            storeId: destStoreId,
            warehouseId: destWarehouseId,
            quantityDelta: -absQty,
          });
          await dbMutate({
            table: 'stock_ledger',
            operation: 'INSERT',
            data: {
              id: uuidv4(),
              organization_id: organizationId,
              medicine_id: variance.medicine_id,
              batch_id: variance.batch_id,
              location_type: destLocationType,
              store_id: destStoreId,
              warehouse_id: destWarehouseId,
              movement_type: 'TRANSFER_DAMAGE_WRITEOFF',
              quantity_delta: -absQty,
              reference_id: transfer?.id,
              reference_type: 'TRANSFER',
              cost_per_unit: unitCostPaise / 100,
              unit_cost_paise: unitCostPaise,
              notes: `Damaged transit stock written off: ${resolutionNotes}`,
              created_by: resolvedBy,
              created_at: nowIso,
            },
          });
        } else if (resolution === 'DESTINATION_CORRECTION') {
          // Release mistakenly flagged damaged units back to available and legacy batch remaining
          await InventoryPositionService.updateStateQuantities({
            organizationId,
            medicineId: variance.medicine_id,
            batchId: variance.batch_id,
            locationType: destLocationType,
            storeId: destStoreId,
            warehouseId: destWarehouseId,
            damagedDelta: -absQty,
          });
          await dbExecute(
            isPostgresActive()
              ? 'UPDATE medicine_batches SET quantity_remaining = COALESCE(quantity_remaining, 0) + ?, updated_at = ? WHERE (id = ? OR _local_id = ?) AND organization_id = ?'
              : 'UPDATE medicine_batches SET quantity_remaining = COALESCE(quantity_remaining, 0) + ?, _updated_at = ? WHERE (id = ? OR _local_id = ?) AND organization_id = ?',
            [absQty, nowIso, variance.batch_id, variance.batch_id, organizationId]
          );
        } else if (resolution === 'RETURN_TO_SOURCE' || resolution === 'SOURCE_CORRECTION') {
          await InventoryPositionService.updateStateQuantities({
            organizationId,
            medicineId: variance.medicine_id,
            batchId: variance.batch_id,
            locationType: destLocationType,
            storeId: destStoreId,
            warehouseId: destWarehouseId,
            damagedDelta: -absQty,
          });
          await InventoryPositionService.adjustStock({
            organizationId,
            medicineId: variance.medicine_id,
            batchId: variance.batch_id,
            locationType: destLocationType,
            storeId: destStoreId,
            warehouseId: destWarehouseId,
            quantityDelta: -absQty,
          });
          await InventoryPositionService.adjustStock({
            organizationId,
            medicineId: variance.medicine_id,
            batchId: variance.batch_id,
            locationType: srcLocationType,
            storeId: srcStoreId,
            warehouseId: srcWarehouseId,
            quantityDelta: absQty,
          });
          await InventoryPositionService.updateStateQuantities({
            organizationId,
            medicineId: variance.medicine_id,
            batchId: variance.batch_id,
            locationType: srcLocationType,
            storeId: srcStoreId,
            warehouseId: srcWarehouseId,
            damagedDelta: absQty,
          });
          await dbMutate({
            table: 'stock_ledger',
            operation: 'INSERT',
            data: {
              id: uuidv4(),
              organization_id: organizationId,
              medicine_id: variance.medicine_id,
              batch_id: variance.batch_id,
              location_type: srcLocationType,
              store_id: srcStoreId,
              warehouse_id: srcWarehouseId,
              movement_type: 'RETURN_TRANSFER_IN',
              quantity_delta: absQty,
              reference_id: transfer?.id,
              reference_type: 'TRANSFER',
              cost_per_unit: unitCostPaise / 100,
              unit_cost_paise: unitCostPaise,
              notes: `Damaged stock returned to source (${resolution}): ${resolutionNotes}`,
              created_by: resolvedBy,
              created_at: nowIso,
            },
          });
        }
      }

      const updatedVariance = await dbMutate({
        table: 'transfer_variances',
        operation: 'UPDATE',
        data: {
          _local_id: variance._local_id || variance.id,
          status: 'RESOLVED',
          resolution,
          resolution_notes: resolutionNotes,
          resolved_by: resolvedBy,
          resolved_at: nowIso,
        },
      });

      const openVariances = await dbQuery<any>(
        `SELECT 1 FROM transfer_variances
         WHERE transfer_id = ? AND organization_id = ? AND status NOT IN ('RESOLVED', 'REJECTED') AND _deleted = 0`,
        [variance.transfer_id, organizationId]
      );

      if (openVariances.length === 0 && transfer) {
        await dbMutate({
          table: 'stock_transfers',
          operation: 'UPDATE',
          data: {
            _local_id: transfer._local_id || transfer.id,
            status: 'CLOSED',
            completed_at: nowIso,
          },
        });

        await dbMutate({
          table: 'transfer_events',
          operation: 'INSERT',
          data: {
            id: uuidv4(),
            transfer_id: transfer.id,
            organization_id: organizationId,
            event_type: 'CLOSED',
            from_status: transfer.status,
            to_status: 'CLOSED',
            performed_by: resolvedBy,
            notes: `Transfer closed following complete variance resolution`,
          },
        });
      }

      return updatedVariance as any;
    });
  }
}
