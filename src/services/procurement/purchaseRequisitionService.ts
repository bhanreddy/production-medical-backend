// purchaseRequisitionService.ts — Demand Consolidation & Requisition Lifecycle Engine
import { dbMutate, dbQuery, dbQueryOne, isPostgresActive, withDbTransaction } from '../../lib/repo';
import { Money } from '../../lib/money';
import { v4 as uuidv4 } from 'uuid';
import {
  PurchaseRequisition,
  PurchaseRequisitionItem,
  RequisitionSource,
  RequisitionPriority,
  RequisitionStatus,
} from '../../domain/procurementTypes';
import { DocumentNumberingService } from '../documentNumbering';
import { ProcurementPolicyService } from './procurementPolicyService';
import { AppError } from '../../lib/appError';

export interface CreateRequisitionParams {
  organizationId: string;
  regionId?: string | null;
  storeId?: string | null;
  warehouseId?: string | null;
  source?: RequisitionSource;
  priority?: RequisitionPriority;
  requiredByDate?: string | null;
  notes?: string | null;
  requestedBy: string;
  items: Array<{
    medicineId: string;
    requestedUnit?: string;
    conversionFactor?: number;
    requestedQuantity: number;
    recommendedQuantity?: number;
    justification?: string;
    preferredSupplierId?: string | null;
    urgency?: RequisitionPriority;
    estimatedCostPaise?: number;
    sourceReference?: string | null;
  }>;
}

export class PurchaseRequisitionService {
  /**
   * Create a new purchase requisition with line items
   */
  static async createRequisition(params: CreateRequisitionParams): Promise<PurchaseRequisition> {
    const {
      organizationId,
      regionId = null,
      storeId = null,
      warehouseId = null,
      source = 'MANUAL',
      priority = 'MEDIUM',
      requiredByDate = null,
      notes = null,
      requestedBy,
      items,
    } = params;

    if (!items || items.length === 0) {
      throw new AppError(400, 'Requisition must contain at least one item');
    }

    return withDbTransaction(async () => {
      const requisitionId = uuidv4();
      const reqNumber = await DocumentNumberingService.generate({
        organizationId,
        storeId,
        documentType: 'PURCHASE_REQUISITION',
      });

      const nowIso = new Date().toISOString();

      const createdReq = await dbMutate({
        table: 'purchase_requisitions',
        operation: 'INSERT',
        data: {
          id: requisitionId,
          _local_id: requisitionId,
          organization_id: organizationId,
          region_id: regionId,
          store_id: storeId,
          warehouse_id: warehouseId,
          requisition_number: reqNumber,
          source,
          requested_by: requestedBy,
          requested_at: nowIso,
          priority,
          required_by_date: requiredByDate,
          status: 'DRAFT',
          notes,
        },
      });

      const createdItems: PurchaseRequisitionItem[] = [];

      for (const it of items) {
        const itemId = uuidv4();
        const unit = it.requestedUnit || 'strip';
        const convFactor = it.conversionFactor || 1.0;
        const baseQty = it.requestedQuantity * convFactor;

        let stockOnHold = 0;
        let availStock = 0;
        let reservedStock = 0;
        let incomingStock = 0;

        const posRow = await dbQueryOne<any>(
          `SELECT SUM(quantity_on_hand) as on_hand, SUM(quantity_available) as avail,
                  SUM(quantity_reserved) as reserved, SUM(quantity_in_transit) as transit
           FROM inventory_positions
           WHERE organization_id = ? AND medicine_id = ? ${storeId ? 'AND store_id = ?' : ''}`,
          storeId ? [organizationId, it.medicineId, storeId] : [organizationId, it.medicineId]
        );

        if (posRow) {
          stockOnHold = Number(posRow.on_hand || 0);
          availStock = Number(posRow.avail || 0);
          reservedStock = Number(posRow.reserved || 0);
          incomingStock = Number(posRow.transit || 0);
        }

        let estCostPaise = it.estimatedCostPaise || 0;
        if (!estCostPaise) {
          const medRow = await dbQueryOne<{ purchase_price?: number }>(
            'SELECT purchase_price FROM medicines WHERE (id = ? OR _local_id = ?) AND organization_id = ?',
            [it.medicineId, it.medicineId, organizationId]
          );
          if (medRow?.purchase_price) {
            estCostPaise = Money.toPaise(medRow.purchase_price) * it.requestedQuantity;
          }
        }

        const itemRecord = await dbMutate({
          table: 'purchase_requisition_items',
          operation: 'INSERT',
          data: {
            id: itemId,
            _local_id: itemId,
            requisition_id: requisitionId,
            organization_id: organizationId,
            medicine_id: it.medicineId,
            requested_unit: unit,
            conversion_factor: convFactor,
            base_quantity: baseQty,
            current_stock: stockOnHold,
            available_stock: availStock,
            reserved_stock: reservedStock,
            incoming_stock: incomingStock,
            recommended_quantity: it.recommendedQuantity || 0,
            requested_quantity: it.requestedQuantity,
            ordered_quantity: 0,
            justification: it.justification || null,
            preferred_supplier_id: it.preferredSupplierId || null,
            urgency: it.urgency || priority,
            estimated_cost_paise: estCostPaise,
            source_reference: it.sourceReference || null,
            status: 'PENDING',
          },
        });

        createdItems.push(itemRecord as any);
      }

      return {
        ...createdReq,
        items: createdItems,
      } as PurchaseRequisition;
    });
  }

  /**
   * Submit requisition for approval
   */
  static async submitRequisition(requisitionId: string, organizationId: string): Promise<PurchaseRequisition> {
    const req = await this.getRequisitionById(requisitionId, organizationId);
    if (!req) throw new AppError(404, 'Requisition not found');
    if (req.status !== 'DRAFT') {
      throw new AppError(409, `Cannot submit requisition in status: ${req.status}`);
    }

    await dbMutate({
      table: 'purchase_requisitions',
      operation: 'UPDATE',
      data: {
        _local_id: req._local_id || req.id,
        status: 'PENDING_APPROVAL',
      },
      whereScope: { organization_id: organizationId },
    });

    return (await this.getRequisitionById(requisitionId, organizationId))!;
  }

  /**
   * Approve a requisition with threshold verification
   */
  static async approveRequisition(params: {
    requisitionId: string;
    organizationId: string;
    approvedBy: string;
    userRole: string;
  }): Promise<PurchaseRequisition> {
    const { requisitionId, organizationId, approvedBy, userRole } = params;

    return withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const locked = await dbQueryOne<any>(
        `SELECT * FROM purchase_requisitions WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0${lockSuffix}`,
        [requisitionId, requisitionId, organizationId]
      );
      if (!locked) throw new AppError(404, 'Requisition not found');
      if (locked.status !== 'PENDING_APPROVAL' && locked.status !== 'DRAFT') {
        throw new AppError(409, `Cannot approve requisition in status: ${locked.status}`);
      }

      const req = (await this.getRequisitionById(requisitionId, organizationId))!;
      const totalEstPaise = (req.items || []).reduce((acc, item) => acc + (Number(item.estimated_cost_paise) || 0), 0);
      const requiredRole = await ProcurementPolicyService.getRequiredApprovalRole(organizationId, totalEstPaise);

      const roleWeight: Record<string, number> = {
        CASHIER: 1,
        PHARMACIST: 2,
        STORE_MANAGER: 3,
        REGIONAL_MANAGER: 4,
        HQ_PROCUREMENT: 5,
        ADMIN: 10,
        OWNER: 10,
        SUPER_ADMIN: 10,
      };

      const userWeight = roleWeight[userRole.toUpperCase()] || 1;
      const requiredWeight = roleWeight[requiredRole] || 3;

      if (userWeight < requiredWeight) {
        throw new AppError(403, `Unauthorized: Value ₹${(totalEstPaise / 100).toFixed(2)} requires ${requiredRole} approval`);
      }

      const nowIso = new Date().toISOString();
      await dbMutate({
        table: 'purchase_requisitions',
        operation: 'UPDATE',
        data: {
          _local_id: req._local_id || req.id,
          status: 'APPROVED',
          approved_by: approvedBy,
          approved_at: nowIso,
        },
        whereScope: { organization_id: organizationId },
      });

      return (await this.getRequisitionById(requisitionId, organizationId))!;
    });
  }

  /**
   * Reject a requisition with reason
   */
  static async rejectRequisition(params: {
    requisitionId: string;
    organizationId: string;
    rejectedBy: string;
    rejectionReason: string;
  }): Promise<PurchaseRequisition> {
    const { requisitionId, organizationId, rejectedBy, rejectionReason } = params;
    const req = await this.getRequisitionById(requisitionId, organizationId);
    if (!req) throw new AppError(404, 'Requisition not found');

    if (!rejectionReason || !rejectionReason.trim()) {
      throw new AppError(400, 'Rejection reason is required');
    }

    const nowIso = new Date().toISOString();
    await dbMutate({
      table: 'purchase_requisitions',
      operation: 'UPDATE',
      data: {
        _local_id: req._local_id || req.id,
        status: 'REJECTED',
        rejected_by: rejectedBy,
        rejected_at: nowIso,
        rejection_reason: rejectionReason,
      },
      whereScope: { organization_id: organizationId },
    });

    return (await this.getRequisitionById(requisitionId, organizationId))!;
  }

  /**
   * Consolidate multi-store demand into a central warehouse requisition
   */
  static async consolidateRequisitions(params: {
    organizationId: string;
    warehouseId: string;
    sourceRequisitionIds: string[];
    requestedBy: string;
    notes?: string;
  }): Promise<PurchaseRequisition> {
    const { organizationId, warehouseId, sourceRequisitionIds, requestedBy, notes } = params;
    if (!sourceRequisitionIds || sourceRequisitionIds.length === 0) {
      throw new AppError(400, 'Must specify source requisitions to consolidate');
    }

    const aggregatedMap = new Map<string, {
      medicineId: string;
      requestedQuantity: number;
      estimatedCostPaise: number;
      preferredSupplierId?: string | null;
      sourceRefs: string[];
    }>();

    for (const reqId of sourceRequisitionIds) {
      const req = await this.getRequisitionById(reqId, organizationId);
      if (!req) continue;

      for (const it of req.items || []) {
        const existing = aggregatedMap.get(it.medicine_id);
        if (existing) {
          existing.requestedQuantity += Number(it.requested_quantity || 0);
          existing.estimatedCostPaise += Number(it.estimated_cost_paise || 0);
          existing.sourceRefs.push(`${req.requisition_number} (Store ${req.store_id || 'N/A'}: ${it.requested_quantity})`);
        } else {
          aggregatedMap.set(it.medicine_id, {
            medicineId: it.medicine_id,
            requestedQuantity: Number(it.requested_quantity || 0),
            estimatedCostPaise: Number(it.estimated_cost_paise || 0),
            preferredSupplierId: it.preferred_supplier_id,
            sourceRefs: [`${req.requisition_number} (Store ${req.store_id || 'N/A'}: ${it.requested_quantity})`],
          });
        }
      }
    }

    const consolidatedItems = Array.from(aggregatedMap.values()).map(entry => ({
      medicineId: entry.medicineId,
      requestedQuantity: entry.requestedQuantity,
      estimatedCostPaise: entry.estimatedCostPaise,
      preferredSupplierId: entry.preferredSupplierId,
      justification: `Consolidated Central Demand from: ${entry.sourceRefs.join(', ')}`,
      sourceReference: entry.sourceRefs.join('; '),
    }));

    return this.createRequisition({
      organizationId,
      warehouseId,
      source: 'WAREHOUSE_REPLENISHMENT',
      priority: 'HIGH',
      requestedBy,
      notes: notes || `Consolidation of ${sourceRequisitionIds.length} store requisitions`,
      items: consolidatedItems,
    });
  }

  /**
   * Fetch requisition with items & medicine names
   */
  static async getRequisitionById(id: string, organizationId: string): Promise<PurchaseRequisition | null> {
    const row = await dbQueryOne<any>(
      `SELECT * FROM purchase_requisitions
       WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0`,
      [id, id, organizationId]
    );

    if (!row) return null;

    const items = await dbQuery<any>(
      `SELECT pri.*, m.name as medicine_name, s.name as preferred_supplier_name
       FROM purchase_requisition_items pri
       LEFT JOIN medicines m ON m.id = pri.medicine_id OR m._local_id = pri.medicine_id
       LEFT JOIN suppliers s ON s.id = pri.preferred_supplier_id OR s._local_id = pri.preferred_supplier_id
       WHERE (pri.requisition_id = ? OR pri.requisition_id = ?) AND pri._deleted = 0`,
      [row.id, row._local_id || row.id]
    );

    return {
      ...row,
      items,
    } as PurchaseRequisition;
  }

  /**
   * List requisitions with filtering
   */
  static async listRequisitions(params: {
    organizationId: string;
    storeId?: string | null;
    warehouseId?: string | null;
    status?: RequisitionStatus;
    source?: RequisitionSource;
    limit?: number;
    offset?: number;
  }): Promise<{ data: PurchaseRequisition[]; total: number }> {
    const { organizationId, storeId, warehouseId, status, source } = params;
    const limit = Math.min(100, Math.max(1, Number(params.limit || 50)));
    const offset = Math.max(0, Number(params.offset || 0));

    let query = `SELECT * FROM purchase_requisitions WHERE organization_id = ? AND _deleted = 0`;
    const values: any[] = [organizationId];

    if (storeId) {
      query += ` AND store_id = ?`;
      values.push(storeId);
    }
    if (warehouseId) {
      query += ` AND warehouse_id = ?`;
      values.push(warehouseId);
    }
    if (status) {
      query += ` AND status = ?`;
      values.push(status);
    }
    if (source) {
      query += ` AND source = ?`;
      values.push(source);
    }

    const countRow = await dbQueryOne<{ total: number | string }>(`SELECT COUNT(*) as total FROM (${query}) AS subq`, values);
    const total = Number(countRow?.total || 0);

    query += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
    values.push(limit, offset);

    const rows = await dbQuery<any>(query, values);
    const data = await Promise.all(rows.map(r => this.getRequisitionById(r.id, organizationId)));
    return { data: data.filter(Boolean) as PurchaseRequisition[], total };
  }

  /**
   * Bulk generate purchase requisition draft from Reorder Recommendations
   */
  static async createRequisitionFromRecommendations(params: {
    organizationId: string;
    storeId?: string | null;
    recommendations: Array<{
      medicineId: string;
      recommendedQuantity: number;
      reason?: string;
      packSize?: number;
    }>;
    requestedBy: string;
  }): Promise<PurchaseRequisition> {
    const { organizationId, storeId = null, recommendations, requestedBy } = params;

    const items = recommendations.map(rec => ({
      medicineId: rec.medicineId,
      requestedQuantity: rec.recommendedQuantity,
      recommendedQuantity: rec.recommendedQuantity,
      justification: rec.reason || 'Generated from Reorder Intelligence Engine',
      urgency: 'HIGH' as RequisitionPriority,
    }));

    return this.createRequisition({
      organizationId,
      storeId,
      source: 'REORDER_ENGINE',
      priority: 'HIGH',
      requestedBy,
      notes: `Auto-generated draft from ${recommendations.length} reorder recommendations`,
      items,
    });
  }

  /**
   * Generate purchase requisition draft from Shortbook items
   */
  static async createRequisitionFromShortbook(params: {
    organizationId: string;
    storeId?: string | null;
    shortbookItems: Array<{
      medicineId: string;
      quantityNeeded: number;
      reason?: string;
      preferredSupplierId?: string | null;
    }>;
    requestedBy: string;
  }): Promise<PurchaseRequisition> {
    const { organizationId, storeId = null, shortbookItems, requestedBy } = params;

    const items = shortbookItems.map(s => ({
      medicineId: s.medicineId,
      requestedQuantity: s.quantityNeeded,
      recommendedQuantity: s.quantityNeeded,
      justification: s.reason || 'High customer demand shortbook item',
      preferredSupplierId: s.preferredSupplierId || null,
      urgency: 'HIGH' as RequisitionPriority,
    }));

    return this.createRequisition({
      organizationId,
      storeId,
      source: 'SHORTBOOK',
      priority: 'HIGH',
      requestedBy,
      notes: `Requisition generated from ${shortbookItems.length} Shortbook customer demand entries`,
      items,
    });
  }
}
