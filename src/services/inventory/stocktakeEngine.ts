// stocktakeEngine.ts — Enterprise Stocktake & Physical Counting Engine
import { v4 as uuidv4 } from 'uuid';
import { AppError } from '../../lib/appError';
import { dbExecute, dbMutate, dbQuery, dbQueryOne, isPostgresActive, joinIdOrLocal, withDbTransaction } from '../../lib/repo';
import {
  StocktakeType,
  CountingMode,
  StocktakeSessionRecord,
  StocktakeItemRecord,
} from '../../domain/inventoryTypes';
import { InventoryPositionService } from '../inventoryPosition';

export interface CreateStocktakeParams {
  organizationId: string;
  storeId?: string | null;
  warehouseId?: string | null;
  name: string;
  type?: StocktakeType;
  scope?: {
    category?: string;
    medicineIds?: string[];
    rackIds?: string[];
    abcClass?: string;
  };
  countingMode?: CountingMode;
  isBlindCount?: boolean;
  isDoubleCount?: boolean;
  initiatedBy: string;
  notes?: string;
}

export class StocktakeEngine {
  static async createSession(params: CreateStocktakeParams): Promise<StocktakeSessionRecord> {
    const {
      organizationId,
      storeId = null,
      warehouseId = null,
      name,
      type = 'FULL',
      scope = {},
      countingMode = 'LIVE_COUNT',
      isBlindCount = false,
      isDoubleCount = false,
      initiatedBy,
      notes = '',
    } = params;

    if (!storeId && !warehouseId) {
      throw new AppError(400, 'Stocktake session must target either a store or a warehouse', 'LOCATION_REQUIRED');
    }
    if (storeId) {
      const st = await dbQueryOne('SELECT id FROM stores WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0 LIMIT 1', [storeId, storeId, organizationId]);
      if (!st) throw new AppError(404, 'Store not found in organization', 'STORE_NOT_FOUND');
    }
    if (warehouseId) {
      const wh = await dbQueryOne('SELECT id FROM warehouses WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0 LIMIT 1', [warehouseId, warehouseId, organizationId]);
      if (!wh) throw new AppError(404, 'Warehouse not found in organization', 'WAREHOUSE_NOT_FOUND');
    }

    const id = uuidv4();
    const now = new Date().toISOString();

    await dbMutate({
      table: 'stocktake_sessions',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: organizationId,
        store_id: storeId,
        warehouse_id: warehouseId,
        name,
        type,
        scope: JSON.stringify(scope),
        counting_mode: countingMode,
        is_blind_count: isBlindCount ? 1 : 0,
        is_double_count: isDoubleCount ? 1 : 0,
        status: 'DRAFT',
        initiated_by: initiatedBy,
        reference_timestamp: now,
        created_at: now,
        updated_at: now,
        notes,
      },
    });

    return (await this.getSession(id, organizationId))!;
  }

  static async getSession(id: string, organizationId?: string): Promise<StocktakeSessionRecord | null> {
    const row = await dbQueryOne<any>(
      `SELECT * FROM stocktake_sessions
       WHERE (id = ? OR _local_id = ?) ${organizationId ? 'AND organization_id = ?' : ''} AND _deleted = 0
       LIMIT 1`,
      organizationId ? [id, id, organizationId] : [id, id],
    );

    if (!row) return null;

    return {
      ...row,
      scope: typeof row.scope === 'string' ? JSON.parse(row.scope || '{}') : row.scope,
      is_blind_count: Boolean(row.is_blind_count),
      is_double_count: Boolean(row.is_double_count),
    } as StocktakeSessionRecord;
  }

  static async startSession(sessionId: string, _userId: string, organizationId?: string): Promise<StocktakeSessionRecord> {
    return await withDbTransaction(async () => {
      const session = await this.getSession(sessionId, organizationId);
      if (!session) throw new AppError(404, 'Stocktake session not found', 'NOT_FOUND');

      if (session.status !== 'DRAFT' && session.status !== 'PLANNED') {
        throw new AppError(400, `Cannot start session in status ${session.status}`, 'INVALID_STATUS');
      }

      const now = new Date().toISOString();
      const locationCol = session.store_id ? 'store_id' : 'warehouse_id';
      const locationId = session.store_id || session.warehouse_id;

      let medicineClause = '';
      const queryParams: any[] = [session.organization_id, session.organization_id];

      if (session.scope?.medicineIds && session.scope.medicineIds.length > 0) {
        const placeholders = session.scope.medicineIds.map(() => '?').join(',');
        medicineClause += ` AND m.id IN (${placeholders})`;
        queryParams.push(...session.scope.medicineIds);
      } else if (session.scope?.category) {
        medicineClause += ' AND m.category = ?';
        queryParams.push(session.scope.category);
      }

      const batchQuery = `
        SELECT mb.id AS batch_id, mb.batch_number, mb.expiry_date, mb.medicine_id,
               mb.purchase_price,
               COALESCE(
                 ip.quantity_on_hand,
                 CASE WHEN ${session.store_id ? 'mb.store_id = ?' : 'ip.id IS NOT NULL'} THEN mb.quantity_remaining ELSE 0 END,
                 0
               ) AS expected_qty
        FROM medicines m
        JOIN medicine_batches mb ON ${joinIdOrLocal('mb.medicine_id', 'm.id', 'm._local_id')}
          AND mb._deleted = 0
          AND (mb.is_disposed = 0 OR mb.is_disposed IS NULL)
          ${session.store_id ? 'AND (mb.store_id = ? OR mb.store_id IS NULL)' : ''}
        LEFT JOIN inventory_positions ip ON ip.batch_id = mb.id
          AND ip.organization_id = ?
          AND ${locationId ? `ip.${locationCol} = ?` : `ip.${locationCol} IS NULL`}
          AND ip._deleted = 0
        WHERE m._deleted = 0
          AND (m.organization_id = ? OR (m.organization_id IS NULL AND m.clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0)))
          AND (ip.id IS NOT NULL OR ${session.store_id ? 'mb.store_id = ?' : '1=0'})
        ${medicineClause}
      `;

      const prefixParams: any[] = [];
      if (session.store_id) prefixParams.push(session.store_id, session.store_id);
      prefixParams.push(session.organization_id);
      if (locationId) prefixParams.push(locationId);
      const scopeSuffixParams = session.store_id ? [session.store_id] : [];
      const [org1, org2, ...filterScopeParams] = queryParams;
      const allParams = [...prefixParams, org1, org2, ...scopeSuffixParams, ...filterScopeParams];

      const candidateBatches = await dbQuery<any>(batchQuery, allParams);

      for (const b of candidateBatches) {
        const itemId = uuidv4();
        const expectedQty = Number(b.expected_qty || 0);
        const unitCost = Math.round((Number(b.purchase_price) || 0) * 100);
        const diff = -expectedQty;
        const valueDiff = diff * unitCost;

        await dbMutate({
          table: 'stocktake_items',
          operation: 'INSERT',
          data: {
            id: itemId,
            _local_id: itemId,
            stocktake_id: session.id,
            organization_id: session.organization_id,
            medicine_id: b.medicine_id,
            batch_id: b.batch_id,
            batch_number: b.batch_number,
            expiry_date: b.expiry_date,
            expected_quantity: expectedQty,
            physical_quantity: 0,
            difference: diff,
            unit_cost_paise: unitCost,
            value_difference_paise: valueDiff,
            recount_status: 'NONE',
            created_at: now,
            updated_at: now,
          },
        });
      }

      await dbExecute(
        `UPDATE stocktake_sessions
         SET status = 'IN_PROGRESS', started_at = ?, reference_timestamp = ?, updated_at = ?
         WHERE id = ?`,
        [now, now, now, session.id],
      );

      return (await this.getSession(session.id, session.organization_id))!;
    });
  }

  static async recordCount(params: {
    stocktakeId: string;
    organizationId?: string;
    medicineId: string;
    batchId?: string | null;
    counterName?: string;
    userId: string;
    scannedBarcode?: string;
    rawQuantity: number;
    unitType?: string;
    conversionFactor?: number;
    deviceId?: string;
    isOfflineSync?: boolean;
    counterRole?: 'COUNTER_A' | 'COUNTER_B';
  }): Promise<{ countId: string; stocktakeItemId: string; physicalQuantity: number; difference: number }> {
    const {
      stocktakeId,
      organizationId,
      medicineId,
      batchId = null,
      counterName = 'Default Counter',
      userId,
      scannedBarcode = '',
      rawQuantity,
      unitType = 'BASE',
      conversionFactor = 1.0,
      deviceId = 'POS-1',
      isOfflineSync = false,
      counterRole = 'COUNTER_A',
    } = params;

    return await withDbTransaction(async () => {
      const session = await this.getSession(stocktakeId, organizationId);
      if (!session) throw new AppError(404, 'Stocktake session not found', 'NOT_FOUND');
      if (session.status !== 'IN_PROGRESS') {
        throw new AppError(400, `Cannot record count in status ${session.status}`, 'INVALID_STATUS');
      }

      const baseQuantity = rawQuantity * conversionFactor;
      const now = new Date().toISOString();

      let item = batchId
        ? await dbQueryOne<any>(
            'SELECT * FROM stocktake_items WHERE stocktake_id = ? AND medicine_id = ? AND batch_id = ? LIMIT 1 FOR UPDATE',
            [session.id, medicineId, batchId],
          )
        : await dbQueryOne<any>(
            'SELECT * FROM stocktake_items WHERE stocktake_id = ? AND medicine_id = ? LIMIT 1 FOR UPDATE',
            [session.id, medicineId],
          );

      let stocktakeItemId = item?.id;
      if (!item) {
        stocktakeItemId = uuidv4();
        const medCost = await dbQueryOne<{ purchase_price?: number; mrp?: number }>(
          'SELECT purchase_price, mrp FROM medicines WHERE id = ? LIMIT 1',
          [medicineId],
        );
        const unitCost = Math.round((Number(medCost?.purchase_price) || 0) * 100);

        await dbMutate({
          table: 'stocktake_items',
          operation: 'INSERT',
          data: {
            id: stocktakeItemId,
            _local_id: stocktakeItemId,
            stocktake_id: session.id,
            organization_id: session.organization_id,
            medicine_id: medicineId,
            batch_id: batchId,
            expected_quantity: 0,
            physical_quantity: 0,
            difference: 0,
            unit_cost_paise: unitCost,
            value_difference_paise: 0,
            recount_status: 'NONE',
            created_at: now,
            updated_at: now,
          },
        });

        item = await dbQueryOne<any>('SELECT * FROM stocktake_items WHERE id = ? LIMIT 1', [stocktakeItemId]);
      }

      const countId = uuidv4();
      await dbMutate({
        table: 'stocktake_counts',
        operation: 'INSERT',
        data: {
          id: countId,
          _local_id: countId,
          stocktake_id: session.id,
          stocktake_item_id: stocktakeItemId,
          medicine_id: medicineId,
          batch_id: batchId,
          counter_name: counterName,
          user_id: userId,
          scanned_barcode: scannedBarcode,
          raw_quantity: rawQuantity,
          unit_type: unitType,
          conversion_factor: conversionFactor,
          base_quantity: baseQuantity,
          device_id: deviceId,
          is_offline_sync: isOfflineSync ? 1 : 0,
          counted_at: now,
          created_at: now,
        },
      });

      let recountStatus = item.recount_status || 'NONE';
      let recountA: number | null = item.recount_count_a != null ? Number(item.recount_count_a) : null;
      let recountB: number | null = item.recount_count_b != null ? Number(item.recount_count_b) : null;
      let totalPhysical = 0;

      if (session.is_double_count) {
        if (counterRole === 'COUNTER_A') {
          recountA = (recountA ?? 0) + baseQuantity;
        } else {
          recountB = (recountB ?? 0) + baseQuantity;
        }

        if (recountA !== null && recountB !== null) {
          recountStatus = recountA === recountB ? 'COMPLETED' : 'CONFLICT';
          totalPhysical = recountB;
        } else {
          recountStatus = 'PENDING_SECOND_COUNT';
          totalPhysical = recountA ?? recountB ?? 0;
        }
      } else {
        const totalCountRow = await dbQueryOne<{ total_qty: number }>(
          'SELECT COALESCE(SUM(base_quantity), 0) AS total_qty FROM stocktake_counts WHERE stocktake_item_id = ?',
          [stocktakeItemId],
        );
        totalPhysical = Number(totalCountRow?.total_qty || 0);
      }

      const difference = totalPhysical - Number(item.expected_quantity || 0);
      const valueDifference = Math.round(difference * Number(item.unit_cost_paise || 0));

      await dbExecute(
        `UPDATE stocktake_items
         SET physical_quantity = ?, difference = ?, value_difference_paise = ?,
             recount_status = ?, recount_count_a = ?, recount_count_b = ?, updated_at = ?
         WHERE id = ?`,
        [totalPhysical, difference, valueDifference, recountStatus, recountA, recountB, now, stocktakeItemId],
      );

      return {
        countId,
        stocktakeItemId,
        physicalQuantity: totalPhysical,
        difference,
      };
    });
  }

  static async getSessionItems(sessionId: string, isManager = false, organizationId?: string): Promise<StocktakeItemRecord[]> {
    const session = await this.getSession(sessionId, organizationId);
    if (!session) throw new AppError(404, 'Stocktake session not found', 'NOT_FOUND');

    const rows = await dbQuery<any>(
      `SELECT si.*, m.name AS medicine_name, m.generic_name, m.category
       FROM stocktake_items si
       JOIN medicines m ON m.id = si.medicine_id
       WHERE si.stocktake_id = ? AND si._deleted = 0
       ORDER BY m.name ASC`,
      [session.id],
    );

    const hideExpected = session.is_blind_count && session.status === 'IN_PROGRESS' && !isManager;

    return rows.map((r) => ({
      ...r,
      expected_quantity: hideExpected ? 0 : Number(r.expected_quantity || 0),
      physical_quantity: Number(r.physical_quantity || 0),
      difference: hideExpected ? 0 : Number(r.difference || 0),
      unit_cost_paise: Number(r.unit_cost_paise || 0),
      value_difference_paise: hideExpected ? 0 : Number(r.value_difference_paise || 0),
    })) as StocktakeItemRecord[];
  }

  static async approveSession(params: {
    sessionId: string;
    organizationId?: string;
    approvedBy: string;
    userRole: string;
    notes?: string;
  }): Promise<StocktakeSessionRecord> {
    const { sessionId, organizationId, approvedBy, userRole, notes = '' } = params;
    return await withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const sessionRow = await dbQueryOne<any>(
        `SELECT * FROM stocktake_sessions
         WHERE (id = ? OR _local_id = ?) ${organizationId ? 'AND organization_id = ?' : ''} AND _deleted = 0
         LIMIT 1${lockSuffix}`,
        organizationId ? [sessionId, sessionId, organizationId] : [sessionId, sessionId],
      );
      if (!sessionRow) throw new AppError(404, 'Stocktake session not found', 'NOT_FOUND');
      if (sessionRow.status !== 'IN_PROGRESS') {
        throw new AppError(409, `Cannot approve stocktake session in status '${sessionRow.status}'`, 'INVALID_STATUS');
      }

      const session = (await this.getSession(sessionRow.id, sessionRow.organization_id))!;
      const items = await this.getSessionItems(session.id, true, session.organization_id);
      const roleUpper = (userRole || '').toUpperCase();
      const canOverrideIncompleteDoubleCount = roleUpper === 'OWNER' || roleUpper === 'ADMIN' || roleUpper === 'SUPER_ADMIN';

      if (session.is_double_count) {
        const unresolvedConflict = items.find((i: any) => i.recount_status === 'CONFLICT');
        if (unresolvedConflict) {
          throw new AppError(
            409,
            'Stocktake has unresolved double-count conflicts between Counter A and Counter B',
            'RECOUNT_CONFLICT',
          );
        }
        const incompleteCount = items.find((i: any) => i.recount_status === 'PENDING_SECOND_COUNT' || i.recount_status === 'NONE');
        if (incompleteCount && !canOverrideIncompleteDoubleCount) {
          throw new AppError(
            409,
            'Double-count stocktake requires both Counter A and Counter B counts (or OWNER/ADMIN approval) before closing',
            'DOUBLE_COUNT_INCOMPLETE',
          );
        }
      }

      const totalAbsVariancePaise = items.reduce(
        (sum, it) => sum + Math.abs(Number(it.value_difference_paise || 0)),
        0,
      );

      if (totalAbsVariancePaise > 500000 && !canOverrideIncompleteDoubleCount) {
        throw new AppError(
          403,
          `High variance value (₹${(totalAbsVariancePaise / 100).toFixed(2)}) requires OWNER or SUPER_ADMIN approval.`,
          'AUTHORIZATION_REQUIRED',
        );
      }

      const now = new Date().toISOString();
      const updatedNotes = [session.notes || '', notes].filter(Boolean).join(' ').trim();
      await dbExecute(
        `UPDATE stocktake_sessions
         SET status = 'APPROVED', approved_by = ?, approved_at = ?, notes = ?, updated_at = ?
         WHERE id = ?`,
        [approvedBy, now, updatedNotes, now, session.id],
      );

      return (await this.getSession(session.id, session.organization_id))!;
    });
  }

  static async postAdjustments(params: {
    sessionId: string;
    organizationId?: string;
    postedBy: string;
    userRole: string;
  }): Promise<{ postedMovementsCount: number; netValueImpactPaise: number }> {
    const { sessionId, organizationId, postedBy } = params;

    return await withDbTransaction(async () => {
      const session = await dbQueryOne<any>(
        `SELECT * FROM stocktake_sessions
         WHERE (id = ? OR _local_id = ?) ${organizationId ? 'AND organization_id = ?' : ''} AND _deleted = 0
         LIMIT 1 FOR UPDATE`,
        organizationId ? [sessionId, sessionId, organizationId] : [sessionId, sessionId],
      );
      if (!session) throw new AppError(404, 'Stocktake session not found', 'NOT_FOUND');

      if (session.status !== 'APPROVED') {
        throw new AppError(400, 'Only APPROVED stocktake sessions can be posted.', 'NOT_APPROVED');
      }

      const items = await this.getSessionItems(session.id, true, session.organization_id);
      const now = new Date().toISOString();
      let postedMovementsCount = 0;
      let netValueImpactPaise = 0;

      const locationType = session.store_id ? 'STORE' : 'WAREHOUSE';

      for (const item of items) {
        const diff = Number(item.difference || 0);
        if (diff === 0) continue;

        const ledgerId = uuidv4();
        await dbMutate({
          table: 'stock_ledger',
          operation: 'INSERT',
          data: {
            id: ledgerId,
            _local_id: ledgerId,
            organization_id: session.organization_id,
            store_id: session.store_id,
            warehouse_id: session.warehouse_id,
            source_location_type: locationType,
            source_location_id: session.store_id || session.warehouse_id,
            destination_location_type: locationType,
            destination_location_id: session.store_id || session.warehouse_id,
            medicine_id: item.medicine_id,
            batch_id: item.batch_id,
            movement_type: 'STOCKTAKE_CORRECTION',
            quantity_delta: diff,
            balance_after: item.physical_quantity,
            reference_id: session.id,
            notes: `Stocktake ${session.name} adjustment. Reason: ${item.variance_reason || 'COUNT_CORRECTION'}`,
            performed_by: postedBy,
            created_at: now,
          },
        });

        if (item.batch_id) {
          await InventoryPositionService.adjustStock({
            organizationId: session.organization_id,
            medicineId: item.medicine_id,
            batchId: item.batch_id,
            locationType,
            storeId: session.store_id,
            warehouseId: session.warehouse_id,
            quantityDelta: diff,
          });

          await dbExecute(
            'UPDATE medicine_batches SET quantity_remaining = MAX(0, COALESCE(quantity_remaining, 0) + ?) WHERE id = ?',
            [diff, item.batch_id],
          );
        }

        postedMovementsCount++;
        netValueImpactPaise += Number(item.value_difference_paise || 0);
      }

      await dbExecute(
        `UPDATE stocktake_sessions SET status = 'POSTED', posted_at = ?, updated_at = ? WHERE id = ?`,
        [now, now, session.id],
      );

      return {
        postedMovementsCount,
        netValueImpactPaise,
      };
    });
  }
}
