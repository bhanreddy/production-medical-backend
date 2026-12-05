// productRecallEngine.ts — Enterprise Drug Recall, Multi-Location Quarantine & Full Sales/Rx Traceability
import { v4 as uuidv4 } from 'uuid';
import { AppError } from '../../lib/appError';
import { dbExecute, dbMutate, dbQuery, dbQueryOne, isPostgresActive, withDbTransaction } from '../../lib/repo';
import { RecallType, RecallSeverity } from '../../domain/inventoryTypes';
import { InventoryPositionService } from '../inventoryPosition';

export interface CreateRecallParams {
  organizationId: string;
  recallReference: string;
  recallType?: RecallType;
  productId: string;
  batchId?: string | null;
  batchNumber?: string | null;
  manufacturer?: string;
  reason: string;
  severity?: RecallSeverity;
  createdBy: string;
  metadata?: any;
}

export class ProductRecallEngine {
  static async createRecall(params: CreateRecallParams): Promise<any> {
    const {
      organizationId,
      recallReference,
      recallType = 'BATCH',
      productId,
      batchId = null,
      batchNumber = null,
      manufacturer = '',
      reason,
      severity = 'CLASS_I',
      createdBy,
      metadata = {},
    } = params;

    const med = await dbQueryOne<any>(
      `SELECT id FROM medicines
       WHERE (id = ? OR _local_id = ?) AND _deleted = 0
         AND (organization_id = ? OR (organization_id IS NULL AND clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0)))
       LIMIT 1`,
      [productId, productId, organizationId, organizationId],
    );
    if (!med) {
      throw new AppError(404, 'Product not found in organization', 'MEDICINE_NOT_FOUND');
    }
    const resolvedProductId = med.id || productId;

    const id = uuidv4();
    const now = new Date().toISOString();

    await dbMutate({
      table: 'product_recalls',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: organizationId,
        recall_reference: recallReference,
        recall_type: recallType,
        product_id: resolvedProductId,
        batch_id: batchId,
        batch_number: batchNumber,
        manufacturer,
        reason,
        severity,
        status: 'DRAFT',
        initiated_at: now,
        created_by: createdBy,
        metadata: JSON.stringify(metadata),
        created_at: now,
        updated_at: now,
      },
    });

    return await this.getRecall(id, organizationId);
  }

  static async getRecall(id: string, organizationId?: string): Promise<any> {
    const row = await dbQueryOne<any>(
      `SELECT pr.*, m.name AS product_name, m.generic_name
       FROM product_recalls pr
       JOIN medicines m ON m.id = pr.product_id
       WHERE (pr.id = ? OR pr._local_id = ?) ${organizationId ? 'AND pr.organization_id = ?' : ''} AND pr._deleted = 0
       LIMIT 1`,
      organizationId ? [id, id, organizationId] : [id, id],
    );

    if (!row) return null;

    const tasks = await dbQuery<any>(
      'SELECT * FROM recall_tasks WHERE recall_id = ? AND _deleted = 0 ORDER BY created_at ASC',
      [row.id],
    );

    return {
      ...row,
      metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata || '{}') : row.metadata,
      tasks,
    };
  }

  /**
   * Activate recall atomically: requires DRAFT status so activation cannot repeat.
   */
  static async activateRecall(recallId: string, activatedBy: string, organizationId?: string): Promise<any> {
    return await withDbTransaction(async () => {
      const recallRow = await dbQueryOne<any>(
        `SELECT * FROM product_recalls
         WHERE (id = ? OR _local_id = ?) ${organizationId ? 'AND organization_id = ?' : ''} AND _deleted = 0
         LIMIT 1 FOR UPDATE`,
        organizationId ? [recallId, recallId, organizationId] : [recallId, recallId],
      );
      if (!recallRow) throw new AppError(404, 'Recall not found', 'NOT_FOUND');
      if (recallRow.status !== 'DRAFT') {
        throw new AppError(409, `Recall is already ${recallRow.status} and cannot be re-activated`, 'INVALID_STATUS');
      }

      const now = new Date().toISOString();
      let posQuery = `
        SELECT ip.*, s.name AS store_name, w.name AS warehouse_name
        FROM inventory_positions ip
        LEFT JOIN stores s ON s.id = ip.store_id
        LEFT JOIN warehouses w ON w.id = ip.warehouse_id
        WHERE ip.organization_id = ? AND ip.medicine_id = ? AND ip.quantity_on_hand > 0 AND ip._deleted = 0
      `;
      const posParams: any[] = [recallRow.organization_id, recallRow.product_id];

      if (recallRow.batch_id) {
        posQuery += ' AND ip.batch_id = ?';
        posParams.push(recallRow.batch_id);
      } else if (recallRow.batch_number) {
        posQuery += ' AND ip.batch_id IN (SELECT id FROM medicine_batches WHERE organization_id = ? AND batch_number = ? AND _deleted = 0)';
        posParams.push(recallRow.organization_id, recallRow.batch_number);
      }

      const affectedPositions = await dbQuery<any>(posQuery, posParams);

      // Mark affected medicine_batches rows as recalled directly as defense-in-depth
      if (recallRow.batch_id) {
        await dbExecute(
          `UPDATE medicine_batches SET is_recalled = ${isPostgresActive() ? 'true' : '1'} WHERE (id = ? OR _local_id = ?) AND organization_id = ?`,
          [recallRow.batch_id, recallRow.batch_id, recallRow.organization_id],
        );
      } else if (recallRow.batch_number) {
        await dbExecute(
          `UPDATE medicine_batches SET is_recalled = ${isPostgresActive() ? 'true' : '1'} WHERE medicine_id = ? AND batch_number = ? AND organization_id = ?`,
          [recallRow.product_id, recallRow.batch_number, recallRow.organization_id],
        );
      } else {
        await dbExecute(
          `UPDATE medicine_batches SET is_recalled = ${isPostgresActive() ? 'true' : '1'} WHERE medicine_id = ? AND organization_id = ?`,
          [recallRow.product_id, recallRow.organization_id],
        );
      }

      for (const pos of affectedPositions) {
        const onHand = Number(pos.quantity_on_hand || 0);
        const alreadyRecalled = Number(pos.quantity_recalled || 0);
        const recallDelta = Math.max(0, onHand - alreadyRecalled);

        if (recallDelta > 0) {
          await InventoryPositionService.updateStateQuantities({
            organizationId: recallRow.organization_id,
            medicineId: pos.medicine_id,
            batchId: pos.batch_id,
            locationType: pos.location_type,
            storeId: pos.store_id,
            warehouseId: pos.warehouse_id,
            recalledDelta: recallDelta,
          });
        }

        const taskId = uuidv4();
        await dbMutate({
          table: 'recall_tasks',
          operation: 'INSERT',
          data: {
            id: taskId,
            _local_id: taskId,
            recall_id: recallRow.id,
            organization_id: recallRow.organization_id,
            store_id: pos.store_id,
            warehouse_id: pos.warehouse_id,
            location_type: pos.location_type,
            expected_units: onHand,
            quarantined_units: 0,
            discrepancy_units: 0,
            status: 'PENDING',
            assigned_to: activatedBy,
            created_at: now,
            updated_at: now,
          },
        });
      }

      await dbExecute(
        `UPDATE product_recalls SET status = 'ACTIVE', updated_at = ? WHERE id = ?`,
        [now, recallRow.id],
      );

      return await this.getRecall(recallRow.id, recallRow.organization_id);
    });
  }

  /**
   * Complete a recall task strictly within tenant ownership.
   */
  static async completeTask(params: {
    taskId: string;
    organizationId?: string;
    quarantinedUnits: number;
    completedBy: string;
    notes?: string;
  }): Promise<any> {
    const { taskId, organizationId, quarantinedUnits, completedBy, notes = '' } = params;
    const task = await dbQueryOne<any>(
      `SELECT * FROM recall_tasks
       WHERE (id = ? OR _local_id = ?) ${organizationId ? 'AND organization_id = ?' : ''} AND _deleted = 0
       LIMIT 1`,
      organizationId ? [taskId, taskId, organizationId] : [taskId, taskId],
    );
    if (!task) throw new AppError(404, 'Recall task not found', 'NOT_FOUND');
    if (task.status === 'COMPLETED') {
      throw new AppError(409, 'Recall task is already completed', 'TASK_ALREADY_COMPLETED');
    }
    if (!Number.isFinite(quarantinedUnits) || quarantinedUnits < 0) {
      throw new AppError(400, 'quarantinedUnits must be non-negative', 'INVALID_QUANTITY');
    }

    const expected = Number(task.expected_units || 0);
    const discrepancy = expected - quarantinedUnits;
    const now = new Date().toISOString();

    await dbExecute(
      `UPDATE recall_tasks
       SET quarantined_units = ?, discrepancy_units = ?, status = 'COMPLETED',
           completed_by = ?, completed_at = ?, notes = ?, updated_at = ?
       WHERE id = ?`,
      [quarantinedUnits, discrepancy, completedBy, now, notes, now, task.id],
    );

    return await dbQueryOne('SELECT * FROM recall_tasks WHERE id = ? LIMIT 1', [task.id]);
  }

  static async traceHistoricalSales(params: {
    organizationId: string;
    productId: string;
    batchId?: string | null;
  }) {
    const { organizationId, productId, batchId = null } = params;

    let query = `
      SELECT si.sale_id, si.quantity AS sold_qty, si.unit_type,
             s.invoice_number, s.sale_date, s.store_id, s.customer_id,
             s.prescription_required, s.prescription_number,
             c.name AS customer_name, c.phone AS customer_phone
      FROM sale_items si
      JOIN sales s ON (s.id = si.sale_id OR s._local_id = si.sale_id) AND (s.is_return = 0 OR s.is_return IS NULL)
      LEFT JOIN customers c ON (c.id = s.customer_id OR c._local_id = s.customer_id)
      WHERE s.organization_id = ? AND si.medicine_id = ? AND s._deleted = 0 AND si._deleted = 0
    `;
    const queryParams: any[] = [organizationId, productId];

    if (batchId) {
      query += ' AND si.batch_id = ?';
      queryParams.push(batchId);
    }

    query += ' ORDER BY s.sale_date DESC';

    const rows = await dbQuery<any>(query, queryParams);

    let totalUnitsSold = 0;
    let identifiedCustomersCount = 0;
    let anonymousCustomersCount = 0;
    const seenCustomers = new Set<string>();

    const invoices = rows.map((r) => {
      const qty = Number(r.sold_qty || 0);
      totalUnitsSold += qty;

      if (r.customer_name && r.customer_name !== 'Walk-in Customer') {
        if (!seenCustomers.has(r.customer_name)) {
          seenCustomers.add(r.customer_name);
          identifiedCustomersCount++;
        }
      } else {
        anonymousCustomersCount++;
      }

      return {
        saleId: r.sale_id,
        invoiceNumber: r.invoice_number || 'N/A',
        saleDate: r.sale_date || '',
        storeId: r.store_id || '',
        quantitySold: qty,
        customerName: r.customer_name || 'Walk-in Customer',
        customerPhone: r.customer_phone || '',
        isPrescription: Boolean(r.prescription_required || r.prescription_number),
      };
    });

    return {
      totalUnitsSold,
      totalInvoicesCount: invoices.length,
      identifiedCustomersCount,
      anonymousCustomersCount,
      invoices,
    };
  }

  static async tracePrescriptionDispensing(params: {
    organizationId: string;
    productId: string;
    batchId?: string | null;
  }): Promise<any[]> {
    const { organizationId, productId, batchId = null } = params;

    let query = `
      SELECT de.*, p.prescription_number, p.doctor_name_snapshot, p.doctor_registration_number_snapshot,
             c.name AS patient_name, c.phone AS patient_phone
      FROM dispensing_events de
      JOIN prescriptions p ON p.id = de.prescription_id
      LEFT JOIN customers c ON c.id = p.patient_id
      WHERE de.organization_id = ? AND de.product_id = ? AND de._deleted = 0
    `;
    const queryParams: any[] = [organizationId, productId];

    if (batchId) {
      query += ' AND de.batch_id = ?';
      queryParams.push(batchId);
    }

    query += ' ORDER BY de.dispensed_at DESC';

    return await dbQuery(query, queryParams);
  }
}
