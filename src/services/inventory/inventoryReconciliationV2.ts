// inventoryReconciliationV2.ts — Enterprise Multi-Layer Reconciliation Engine V2
import { v4 as uuidv4 } from 'uuid';
import { AppError } from '../../lib/appError';
import { dbExecute, dbMutate, dbQuery, dbQueryOne, withDbTransaction } from '../../lib/repo';
import { LocationType } from '../../domain/units';
import { InventoryPositionService } from '../inventoryPosition';

export type ReconciliationStatusV2 =
  | 'MATCHED'
  | 'POSITION_MISMATCH'
  | 'LEDGER_MISMATCH'
  | 'LEGACY_MISMATCH'
  | 'ORPHAN_LEDGER'
  | 'ORPHAN_POSITION'
  | 'INVALID_NEGATIVE';

export interface ReconciliationDiagnosticItem {
  medicineId: string;
  medicineName: string;
  batchId: string;
  batchNumber: string;
  storeId: string | null;
  warehouseId: string | null;
  ledgerBalance: number;
  positionOnHand: number;
  positionAvailable: number;
  legacyBatchRemaining: number;
  status: ReconciliationStatusV2;
  discrepancyDelta: number;
  actionRequired: boolean;
}

export class InventoryReconciliationServiceV2 {
  static async reconcile(params: {
    organizationId: string;
    storeId?: string | null;
    warehouseId?: string | null;
    medicineId?: string | null;
  }): Promise<{
    summary: {
      totalBatchesChecked: number;
      matchedCount: number;
      mismatchCount: number;
      invalidNegativeCount: number;
    };
    diagnostics: ReconciliationDiagnosticItem[];
  }> {
    const { organizationId, storeId = null, warehouseId = null, medicineId = null } = params;

    const locationCol = storeId ? 'store_id' : 'warehouse_id';
    const targetId = storeId || warehouseId;
    const medClause = medicineId ? ' AND mb.medicine_id = ?' : '';

    const batchesQuery = `
      SELECT mb.id AS batch_id, mb.batch_number, mb.medicine_id, m.name AS medicine_name,
             COALESCE(mb.quantity_remaining, 0) AS legacy_remaining,
             COALESCE(ip.quantity_on_hand, 0) AS pos_on_hand,
             COALESCE(ip.quantity_available, 0) AS pos_available
      FROM medicine_batches mb
      JOIN medicines m ON m.id = mb.medicine_id
      LEFT JOIN inventory_positions ip
        ON ip.batch_id = mb.id
        AND ip.organization_id = ?
        AND ${targetId ? `ip.${locationCol} = ?` : `ip.${locationCol} IS NULL`}
        AND ip._deleted = 0
      WHERE mb._deleted = 0 AND (mb.is_disposed = 0 OR mb.is_disposed IS NULL)
        AND (mb.organization_id = ? OR (mb.organization_id IS NULL AND mb.clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0)))
        AND (m.organization_id = ? OR m.organization_id IS NULL)
      ${medClause}
    `;

    const allParams = targetId
      ? [organizationId, targetId, organizationId, organizationId, organizationId, ...(medicineId ? [medicineId] : [])]
      : [organizationId, organizationId, organizationId, organizationId, ...(medicineId ? [medicineId] : [])];

    const batchRows = await dbQuery<any>(batchesQuery, allParams);

    const diagnostics: ReconciliationDiagnosticItem[] = [];
    let matchedCount = 0;
    let mismatchCount = 0;
    let invalidNegativeCount = 0;

    for (const row of batchRows) {
      let ledgerQuery = `
        SELECT COALESCE(SUM(quantity_delta), 0) AS net_delta
        FROM stock_ledger
        WHERE batch_id = ? AND organization_id = ? AND _deleted = 0
      `;
      const ledgerParams: any[] = [row.batch_id, organizationId];
      if (targetId) {
        ledgerQuery += ` AND ${locationCol} = ?`;
        ledgerParams.push(targetId);
      }

      const ledgerResult = await dbQueryOne<{ net_delta: number }>(ledgerQuery, ledgerParams);
      const ledgerBalance = Number(ledgerResult?.net_delta || 0);
      const positionOnHand = Number(row.pos_on_hand || 0);
      const legacyRemaining = Number(row.legacy_remaining || 0);

      let status: ReconciliationStatusV2 = 'MATCHED';
      let discrepancyDelta = 0;

      if (positionOnHand < 0 || ledgerBalance < 0 || legacyRemaining < 0) {
        status = 'INVALID_NEGATIVE';
        discrepancyDelta = positionOnHand - ledgerBalance;
        invalidNegativeCount++;
      } else if (positionOnHand === ledgerBalance && positionOnHand === legacyRemaining) {
        status = 'MATCHED';
        matchedCount++;
      } else if (positionOnHand !== ledgerBalance && positionOnHand === legacyRemaining) {
        status = 'LEDGER_MISMATCH';
        discrepancyDelta = positionOnHand - ledgerBalance;
        mismatchCount++;
      } else if (positionOnHand !== legacyRemaining && positionOnHand === ledgerBalance) {
        status = 'LEGACY_MISMATCH';
        discrepancyDelta = positionOnHand - legacyRemaining;
        mismatchCount++;
      } else {
        status = 'POSITION_MISMATCH';
        discrepancyDelta = positionOnHand - ledgerBalance;
        mismatchCount++;
      }

      diagnostics.push({
        medicineId: row.medicine_id,
        medicineName: row.medicine_name,
        batchId: row.batch_id,
        batchNumber: row.batch_number,
        storeId,
        warehouseId,
        ledgerBalance,
        positionOnHand,
        positionAvailable: Number(row.pos_available || 0),
        legacyBatchRemaining: legacyRemaining,
        status,
        discrepancyDelta,
        actionRequired: status !== 'MATCHED',
      });
    }

    return {
      summary: {
        totalBatchesChecked: batchRows.length,
        matchedCount,
        mismatchCount,
        invalidNegativeCount,
      },
      diagnostics,
    };
  }

  /**
   * Execute compensating repair adjustment movement atomically inside a tenant-scoped transaction.
   */
  static async repairDiscrepancy(params: {
    organizationId: string;
    medicineId: string;
    batchId: string;
    locationType: LocationType;
    storeId?: string | null;
    warehouseId?: string | null;
    targetPhysicalQuantity: number;
    reason: string;
    approvedBy: string;
  }): Promise<{ repairedMovementId: string; newOnHandQuantity: number }> {
    const {
      organizationId,
      medicineId,
      batchId,
      locationType,
      storeId = null,
      warehouseId = null,
      targetPhysicalQuantity,
      reason,
      approvedBy,
    } = params;

    if (!Number.isFinite(targetPhysicalQuantity) || targetPhysicalQuantity < 0) {
      throw new AppError(400, 'Target physical quantity must be non-negative', 'INVALID_QUANTITY');
    }

    return await withDbTransaction(async () => {
      const batchRow = await dbQueryOne<any>(
        `SELECT id, clinic_id FROM medicine_batches
         WHERE (id = ? OR _local_id = ?) AND _deleted = 0
           AND (organization_id = ? OR (organization_id IS NULL AND clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0)))
         LIMIT 1 FOR UPDATE`,
        [batchId, batchId, organizationId, organizationId],
      );
      if (!batchRow) {
        throw new AppError(404, 'Batch not found in organization', 'BATCH_NOT_FOUND');
      }

      const pos = await InventoryPositionService.getOrCreatePosition({
        organizationId,
        medicineId,
        batchId: batchRow.id,
        locationType,
        storeId,
        warehouseId,
      });

      const currentOnHand = Number(pos.quantity_on_hand || 0);
      const delta = targetPhysicalQuantity - currentOnHand;
      const now = new Date().toISOString();

      if (delta === 0) {
        throw new AppError(400, 'Target physical quantity matches current on hand; no adjustment needed.', 'NO_OP');
      }

      const ledgerId = uuidv4();
      await dbMutate({
        table: 'stock_ledger',
        operation: 'INSERT',
        data: {
          id: ledgerId,
          _local_id: ledgerId,
          organization_id: organizationId,
          clinic_id: batchRow.clinic_id || null,
          store_id: storeId,
          warehouse_id: warehouseId,
          source_location_type: locationType,
          source_location_id: storeId || warehouseId,
          destination_location_type: locationType,
          destination_location_id: storeId || warehouseId,
          medicine_id: medicineId,
          batch_id: batchRow.id,
          movement_type: 'RECONCILIATION_CORRECTION',
          quantity_delta: delta,
          balance_after: targetPhysicalQuantity,
          reference_id: ledgerId,
          notes: `Reconciliation repair: ${reason}`,
          performed_by: approvedBy,
          created_at: now,
        },
      });

      await InventoryPositionService.adjustStock({
        organizationId,
        medicineId,
        batchId: batchRow.id,
        locationType,
        storeId,
        warehouseId,
        quantityDelta: delta,
      });

      await dbExecute(
        'UPDATE medicine_batches SET quantity_remaining = ? WHERE id = ?',
        [targetPhysicalQuantity, batchRow.id],
      );

      return {
        repairedMovementId: ledgerId,
        newOnHandQuantity: targetPhysicalQuantity,
      };
    });
  }
}
