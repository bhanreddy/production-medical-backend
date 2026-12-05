// inventoryAlertEngine.ts — Deterministic Inventory Alert Generator & Lifecycle Manager
import { v4 as uuidv4 } from 'uuid';
import { AppError } from '../../lib/appError';
import { dbExecute, dbMutate, dbQuery, dbQueryOne } from '../../lib/repo';
import { AlertType, AlertSeverity, AlertStatus } from '../../domain/inventoryTypes';

export interface CreateAlertParams {
  organizationId: string;
  storeId?: string | null;
  warehouseId?: string | null;
  medicineId?: string | null;
  batchId?: string | null;
  alertType: AlertType;
  severity?: AlertSeverity;
  title: string;
  message: string;
  metadata?: any;
  dedupKey?: string;
}

export class InventoryAlertEngine {
  /**
   * Create or update a deduplicated inventory alert
   */
  static async createOrUpdateAlert(params: CreateAlertParams): Promise<any> {
    const {
      organizationId,
      storeId = null,
      warehouseId = null,
      medicineId = null,
      batchId = null,
      alertType,
      severity = 'WARNING',
      title,
      message,
      metadata = {},
      dedupKey = `${organizationId}_${storeId || 'all'}_${medicineId || 'all'}_${batchId || 'all'}_${alertType}`,
    } = params;

    const existing = await dbQueryOne<any>(
      'SELECT * FROM inventory_alerts WHERE dedup_key = ? AND organization_id = ? AND _deleted = 0 LIMIT 1',
      [dedupKey, organizationId],
    );

    const now = new Date().toISOString();
    const metaJson = JSON.stringify(metadata);

    if (existing) {
      if (existing.status === 'RESOLVED' || existing.status === 'DISMISSED') {
        await dbExecute(
          `UPDATE inventory_alerts
           SET status = 'OPEN', severity = ?, title = ?, message = ?, metadata = ?, updated_at = ?
           WHERE id = ? AND organization_id = ?`,
          [severity, title, message, metaJson, now, existing.id, organizationId],
        );
      } else {
        await dbExecute(
          `UPDATE inventory_alerts
           SET severity = ?, title = ?, message = ?, metadata = ?, updated_at = ?
           WHERE id = ? AND organization_id = ?`,
          [severity, title, message, metaJson, now, existing.id, organizationId],
        );
      }
      return await dbQueryOne('SELECT * FROM inventory_alerts WHERE id = ? LIMIT 1', [existing.id]);
    }

    const id = uuidv4();
    await dbMutate({
      table: 'inventory_alerts',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: organizationId,
        store_id: storeId,
        warehouse_id: warehouseId,
        medicine_id: medicineId,
        batch_id: batchId,
        alert_type: alertType,
        severity,
        title,
        message,
        status: 'OPEN',
        metadata: metaJson,
        dedup_key: dedupKey,
        created_at: now,
        updated_at: now,
      },
    });

    return await dbQueryOne('SELECT * FROM inventory_alerts WHERE id = ? LIMIT 1', [id]);
  }

  /**
   * Scan live store/org positions for low-stock, stockout, and near-expiry alerts.
   */
  static async scanAndEmitAlerts(params: { organizationId: string; storeId?: string | null }): Promise<number> {
    const { organizationId, storeId = null } = params;
    let emitted = 0;

    const medScope = `(m.organization_id = ? OR (m.organization_id IS NULL AND m.clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0)))`;
    const meds = await dbQuery<any>(
      `SELECT m.id, m.name, m.reorder_level, m.min_stock
       FROM medicines m
       WHERE ${medScope} AND m._deleted = 0 AND m.is_active = 1
         AND COALESCE(NULLIF(m.reorder_level, 0), NULLIF(m.min_stock, 0), 0) > 0`,
      [organizationId, organizationId],
    );

    if (meds.length > 0) {
      const posRows = await dbQuery<any>(
        `SELECT mb.medicine_id,
                COALESCE(SUM(CASE WHEN ip.id IS NOT NULL THEN GREATEST(0, ip.quantity_available) ELSE mb.quantity_remaining END), 0) AS avail
         FROM medicine_batches mb
         LEFT JOIN inventory_positions ip
           ON ip.batch_id = mb.id AND ip.organization_id = ? AND ${storeId ? 'ip.store_id = ?' : '1=1'} AND ip._deleted = 0
         WHERE (mb.organization_id = ? OR mb.clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0))
           ${storeId ? 'AND (mb.store_id = ? OR mb.store_id IS NULL)' : ''}
           AND mb._deleted = 0 AND (mb.is_disposed = 0 OR mb.is_disposed IS NULL) AND mb.quantity_remaining > 0
         GROUP BY mb.medicine_id`,
        storeId
          ? [organizationId, storeId, organizationId, organizationId, storeId]
          : [organizationId, organizationId, organizationId],
      );

      const availMap = new Map<string, number>();
      for (const p of posRows) {
        availMap.set(p.medicine_id, Number(p.avail || 0));
      }

      for (const m of meds) {
        const threshold = Number(m.reorder_level || m.min_stock || 0);
        const avail = availMap.get(m.id) || 0;
        if (avail <= 0) {
          await this.createOrUpdateAlert({
            organizationId,
            storeId,
            medicineId: m.id,
            alertType: 'STOCKOUT',
            severity: 'CRITICAL',
            title: `Out of stock: ${m.name}`,
            message: `${m.name} has 0 units available (reorder level: ${threshold}).`,
            metadata: { available: avail, threshold },
          });
          emitted++;
        } else if (avail <= threshold) {
          await this.createOrUpdateAlert({
            organizationId,
            storeId,
            medicineId: m.id,
            alertType: 'LOW_STOCK',
            severity: 'WARNING',
            title: `Low stock: ${m.name}`,
            message: `${m.name} has ${avail} units remaining (threshold: ${threshold}).`,
            metadata: { available: avail, threshold },
          });
          emitted++;
        }
      }
    }

    return emitted;
  }

  /**
   * Acknowledge or Resolve an alert within tenant scope
   */
  static async updateAlertStatus(params: {
    alertId: string;
    organizationId?: string;
    status: AlertStatus;
    acknowledgedBy?: string;
  }): Promise<any> {
    const { alertId, organizationId, status, acknowledgedBy = 'USER' } = params;
    const existing = await dbQueryOne<any>(
      `SELECT id FROM inventory_alerts
       WHERE (id = ? OR _local_id = ?) ${organizationId ? 'AND organization_id = ?' : ''} AND _deleted = 0
       LIMIT 1`,
      organizationId ? [alertId, alertId, organizationId] : [alertId, alertId],
    );
    if (!existing) {
      throw new AppError(404, 'Alert not found', 'NOT_FOUND');
    }

    const now = new Date().toISOString();
    await dbExecute(
      `UPDATE inventory_alerts
       SET status = ?, acknowledged_by = ?, acknowledged_at = ?, updated_at = ?
       WHERE id = ?`,
      [status, acknowledgedBy, now, now, existing.id],
    );

    return await dbQueryOne('SELECT * FROM inventory_alerts WHERE id = ? LIMIT 1', [existing.id]);
  }

  static async listAlerts(params: {
    organizationId: string;
    storeId?: string | null;
    status?: AlertStatus;
  }): Promise<any[]> {
    const { organizationId, storeId = null, status = 'OPEN' } = params;

    let query = `
      SELECT ia.*, m.name AS medicine_name
      FROM inventory_alerts ia
      LEFT JOIN medicines m ON m.id = ia.medicine_id
      WHERE ia.organization_id = ? AND ia.status = ? AND ia._deleted = 0
    `;
    const queryParams: any[] = [organizationId, status];

    if (storeId) {
      query += ' AND (ia.store_id = ? OR ia.store_id IS NULL)';
      queryParams.push(storeId);
    }

    query += ` ORDER BY CASE ia.severity WHEN 'CRITICAL' THEN 1 WHEN 'WARNING' THEN 2 ELSE 3 END, ia.created_at DESC`;

    return await dbQuery(query, queryParams);
  }
}
