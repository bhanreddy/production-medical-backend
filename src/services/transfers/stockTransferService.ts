// stockTransferService.ts — Enterprise Stock Transfer Document Lifecycle Engine
import { dbQuery, dbQueryOne, dbMutate, isPostgresActive, withDbTransaction } from '../../lib/repo';
import { AppError } from '../../lib/appError';
import { v4 as uuidv4 } from 'uuid';
import {
  StockTransfer,
  TransferType,
  TransferPriority,
  TransferSourceReason,
} from '../../domain/transferTypes';
import { LocationType } from '../../domain/units';
import { DocumentNumberingService } from '../documentNumbering';
import { LocationService } from './locationService';
import { TransferPolicyService } from './transferPolicyService';
import { TransferAllocationService } from './transferAllocationService';

const ROLE_WEIGHT: Record<string, number> = {
  SYSTEM: 100,
  SUPER_ADMIN: 10,
  OWNER: 10,
  ADMIN: 10,
  HQ_PROCUREMENT: 5,
  REGIONAL_MANAGER: 4,
  STORE_MANAGER: 3,
  PHARMACIST: 2,
  STAFF: 1,
  CASHIER: 1,
};

export class StockTransferService {
  /**
   * Create a new Stock Transfer in DRAFT or REQUESTED status
   */
  static async createTransfer(params: {
    organizationId: string;
    transferType: TransferType;
    sourceLocationType: LocationType;
    sourceLocationId: string;
    destinationLocationType: LocationType;
    destinationLocationId: string;
    priority?: TransferPriority;
    reason?: TransferSourceReason;
    requestedBy: string;
    requiredByDate?: string;
    stockStateTransferred?: 'AVAILABLE' | 'QUARANTINED' | 'RECALLED' | 'DAMAGED';
    notes?: string;
    idempotencyKey?: string;
    items: Array<{
      medicineId: string;
      requestedUnit?: string;
      conversionFactor?: number;
      requestedQuantity: number;
      notes?: string;
    }>;
  }): Promise<StockTransfer> {
    const {
      organizationId,
      transferType,
      sourceLocationType,
      sourceLocationId,
      destinationLocationType,
      destinationLocationId,
      priority = 'NORMAL',
      reason = 'MANUAL',
      requestedBy,
      requiredByDate,
      stockStateTransferred = 'AVAILABLE',
      notes,
      idempotencyKey,
      items,
    } = params;

    if (!organizationId || organizationId === 'default-org') {
      throw new AppError(400, 'Valid organizationId is required');
    }

    const sourceLoc = await LocationService.resolveLocation(sourceLocationType, sourceLocationId, organizationId);
    const destLoc = await LocationService.resolveLocation(destinationLocationType, destinationLocationId, organizationId);

    if (sourceLoc.organizationId !== destLoc.organizationId) {
      throw new AppError(
        403,
        `Cross-organization transfer blocked between ${sourceLoc.organizationId} and ${destLoc.organizationId}`
      );
    }

    if (sourceLocationType === destinationLocationType && sourceLoc.id === destLoc.id) {
      throw new AppError(400, 'Source location and destination location cannot be identical');
    }

    if (!items || items.length === 0) {
      throw new AppError(400, 'Transfer must include at least one medicine item');
    }

    for (const item of items) {
      if (!Number.isFinite(Number(item.requestedQuantity)) || Number(item.requestedQuantity) <= 0) {
        throw new AppError(400, `Invalid requestedQuantity for medicine ${item.medicineId}`);
      }
      if (item.conversionFactor !== undefined && (!Number.isFinite(Number(item.conversionFactor)) || Number(item.conversionFactor) <= 0)) {
        throw new AppError(400, `Invalid conversionFactor for medicine ${item.medicineId}`);
      }
    }

    return await withDbTransaction(async () => {
      if (idempotencyKey) {
        const existing = await dbQueryOne<any>(
          'SELECT * FROM stock_transfers WHERE idempotency_key = ? AND organization_id = ? AND _deleted = 0',
          [idempotencyKey, organizationId]
        );
        if (existing) {
          return (await this.getTransferById(existing.id, organizationId))!;
        }
      }

      const transferId = uuidv4();
      const nowIso = new Date().toISOString();
      const customPrefix = `${sourceLoc.code || 'SRC'}/${destLoc.code || 'DST'}/TRF`;
      const transferNumber = await DocumentNumberingService.generate({
        organizationId,
        storeId: sourceLocationType === 'STORE' ? sourceLoc.id : null,
        documentType: 'TRANSFER',
        customPrefix,
      });

      let totalQuantity = 0;
      let totalEstimatedValuePaise = 0;

      // Validate medicines belong to this organization before inserting lines
      const resolvedItems: Array<{
        itemId: string;
        medicineId: string;
        medicineName: string;
        requestedUnit: string;
        convFactor: number;
        requestedQuantity: number;
        baseQty: number;
        unitCost: number;
        lineValue: number;
        notes: string | null;
      }> = [];

      for (const item of items) {
        const med = await dbQueryOne<any>(
          `SELECT * FROM medicines
           WHERE (id = ? OR _local_id = ?)
             AND (organization_id = ? OR clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0))
             AND _deleted = 0
           LIMIT 1`,
          [item.medicineId, item.medicineId, organizationId, organizationId]
        );
        if (!med) {
          throw new AppError(404, `Medicine ${item.medicineId} not found in organization`);
        }

        const convFactor = Number(item.conversionFactor || 1.0);
        const requestedQty = Number(item.requestedQuantity);
        const baseQty = requestedQty * convFactor;
        const unitCost = Math.round(Number(med.purchase_price || 0) * 100);
        const lineValue = Math.round(baseQty * unitCost);

        totalQuantity += baseQty;
        totalEstimatedValuePaise += lineValue;

        resolvedItems.push({
          itemId: uuidv4(),
          medicineId: med.id,
          medicineName: med.name || 'Unknown Item',
          requestedUnit: item.requestedUnit || 'strip',
          convFactor,
          requestedQuantity: requestedQty,
          baseQty,
          unitCost,
          lineValue,
          notes: item.notes || null,
        });
      }

      await dbMutate({
        table: 'stock_transfers',
        operation: 'INSERT',
        data: {
          id: transferId,
          _local_id: transferId,
          organization_id: organizationId,
          transfer_number: transferNumber,
          transfer_type: transferType,
          source_location_type: sourceLocationType,
          source_location_id: sourceLoc.id,
          destination_location_type: destinationLocationType,
          destination_location_id: destLoc.id,
          source_name: sourceLoc.name,
          destination_name: destLoc.name,
          priority,
          reason,
          status: 'REQUESTED',
          stock_state_transferred: stockStateTransferred,
          total_items: resolvedItems.length,
          total_quantity_requested: totalQuantity,
          total_value_paise: totalEstimatedValuePaise,
          requested_by: requestedBy,
          requested_at: nowIso,
          required_by_date: requiredByDate || null,
          notes: notes || null,
          idempotency_key: idempotencyKey || null,
        },
      });

      for (const ri of resolvedItems) {
        await dbMutate({
          table: 'stock_transfer_items',
          operation: 'INSERT',
          data: {
            id: ri.itemId,
            _local_id: ri.itemId,
            transfer_id: transferId,
            organization_id: organizationId,
            medicine_id: ri.medicineId,
            medicine_name: ri.medicineName,
            requested_unit: ri.requestedUnit,
            conversion_factor: ri.convFactor,
            requested_quantity: ri.requestedQuantity,
            base_quantity_requested: ri.baseQty,
            unit_cost_paise: ri.unitCost,
            total_value_paise: ri.lineValue,
            notes: ri.notes,
          },
        });
      }

      await dbMutate({
        table: 'transfer_events',
        operation: 'INSERT',
        data: {
          id: uuidv4(),
          transfer_id: transferId,
          organization_id: organizationId,
          event_type: 'REQUESTED',
          from_status: 'DRAFT',
          to_status: 'REQUESTED',
          performed_by: requestedBy,
          notes: `Created transfer request for ${resolvedItems.length} SKUs`,
        },
      });

      const policyRole = await TransferPolicyService.getRequiredApprovalRole(
        organizationId,
        totalEstimatedValuePaise,
        transferType
      );
      if (policyRole === 'AUTO') {
        return await this.approveTransfer({
          transferId,
          organizationId,
          approvedBy: 'SYSTEM_AUTO',
          userRole: 'SYSTEM',
        });
      }

      return (await this.getTransferById(transferId, organizationId))!;
    });
  }

  /**
   * Approve a transfer request (validating approval tier authority & Maker-Checker)
   */
  static async approveTransfer(params: {
    transferId: string;
    organizationId: string;
    approvedBy: string;
    userRole?: string;
  }): Promise<StockTransfer> {
    const { transferId, organizationId, approvedBy, userRole } = params;

    return await withDbTransaction(async () => {
      const transfer = await dbQueryOne<any>(
        `SELECT * FROM stock_transfers
         WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0
         ${isPostgresActive() ? 'FOR UPDATE' : ''}`,
        [transferId, transferId, organizationId]
      );

      if (!transfer) throw new AppError(404, `Transfer not found: ${transferId}`);

      if (transfer.status !== 'REQUESTED' && transfer.status !== 'PENDING_APPROVAL') {
        throw new AppError(409, `Cannot approve transfer in status: ${transfer.status}`);
      }

      const policy = await TransferPolicyService.getPolicy(organizationId);

      // Resolve effective role weight
      let effectiveRole = (userRole || '').toUpperCase();
      if (!effectiveRole && approvedBy && approvedBy !== 'SYSTEM_AUTO') {
        const uoa = await dbQueryOne<any>(
          `SELECT role FROM user_organization_access
           WHERE user_id = ? AND organization_id = ? AND is_active = 1 AND _deleted = 0 LIMIT 1`,
          [approvedBy, organizationId]
        );
        if (uoa?.role) {
          effectiveRole = String(uoa.role).toUpperCase();
        } else {
          const usr = await dbQueryOne<any>(
            `SELECT role FROM users WHERE id = ? AND _deleted = 0 LIMIT 1`,
            [approvedBy]
          );
          if (usr?.role) effectiveRole = String(usr.role).toUpperCase();
        }
      }

      if (approvedBy !== 'SYSTEM_AUTO') {
        const requiredTier = await TransferPolicyService.getRequiredApprovalRole(
          organizationId,
          Number(transfer.total_value_paise || 0),
          transfer.transfer_type
        );
        const minTier = requiredTier === 'AUTO' ? 'STORE_MANAGER' : requiredTier;
        const callerWeight = ROLE_WEIGHT[effectiveRole] ?? 0;
        const requiredWeight = ROLE_WEIGHT[minTier] ?? 3;
        if (callerWeight < requiredWeight) {
          throw new AppError(
            403,
            `Insufficient authority (${effectiveRole || 'UNKNOWN'}) to approve transfer; requires ${minTier}`
          );
        }
      }

      // Maker-checker validation
      if (policy.enforceMakerChecker && transfer.requested_by === approvedBy && approvedBy !== 'SYSTEM_AUTO') {
        throw new AppError(403, 'Maker-Checker Violation: Transfer creator cannot approve their own transfer');
      }

      const nowIso = new Date().toISOString();
      await dbMutate({
        table: 'stock_transfers',
        operation: 'UPDATE',
        data: {
          _local_id: transfer._local_id || transfer.id,
          status: 'APPROVED',
          approved_by: approvedBy,
          approved_at: nowIso,
        },
      });

      await dbMutate({
        table: 'transfer_events',
        operation: 'INSERT',
        data: {
          id: uuidv4(),
          transfer_id: transfer.id,
          organization_id: organizationId,
          event_type: 'APPROVED',
          from_status: transfer.status,
          to_status: 'APPROVED',
          performed_by: approvedBy,
          notes: `Transfer approved by ${approvedBy}`,
        },
      });

      if (policy.requireFefoAllocation) {
        try {
          await TransferAllocationService.allocateTransfer({
            transferId: transfer.id,
            organizationId,
            allocatedBy: approvedBy,
          });
        } catch {
          // If insufficient stock, keep in APPROVED status for manual allocation (SAVEPOINT rolled back automatically)
        }
      }

      return (await this.getTransferById(transfer.id, organizationId))!;
    });
  }

  /**
   * Reject a transfer request
   */
  static async rejectTransfer(params: {
    transferId: string;
    organizationId: string;
    rejectedBy: string;
    rejectionReason: string;
  }): Promise<StockTransfer> {
    const { transferId, organizationId, rejectedBy, rejectionReason } = params;

    return await withDbTransaction(async () => {
      const transfer = await dbQueryOne<any>(
        `SELECT * FROM stock_transfers
         WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0
         ${isPostgresActive() ? 'FOR UPDATE' : ''}`,
        [transferId, transferId, organizationId]
      );

      if (!transfer) throw new AppError(404, `Transfer not found: ${transferId}`);
      if (transfer.status !== 'REQUESTED' && transfer.status !== 'PENDING_APPROVAL') {
        throw new AppError(409, `Cannot reject transfer in status: ${transfer.status}`);
      }

      const nowIso = new Date().toISOString();
      await dbMutate({
        table: 'stock_transfers',
        operation: 'UPDATE',
        data: {
          _local_id: transfer._local_id || transfer.id,
          status: 'REJECTED',
          rejected_by: rejectedBy,
          rejected_at: nowIso,
          rejection_reason: rejectionReason,
        },
      });

      await dbMutate({
        table: 'transfer_events',
        operation: 'INSERT',
        data: {
          id: uuidv4(),
          transfer_id: transfer.id,
          organization_id: organizationId,
          event_type: 'REJECTED',
          from_status: transfer.status,
          to_status: 'REJECTED',
          performed_by: rejectedBy,
          notes: `Rejected: ${rejectionReason}`,
        },
      });

      return (await this.getTransferById(transfer.id, organizationId))!;
    });
  }

  /**
   * Cancel a transfer with stage-aware reservation release
   */
  static async cancelTransfer(params: {
    transferId: string;
    organizationId: string;
    cancelledBy: string;
    cancellationReason?: string;
  }): Promise<StockTransfer> {
    const { transferId, organizationId, cancelledBy, cancellationReason } = params;

    return await withDbTransaction(async () => {
      const transfer = await dbQueryOne<any>(
        `SELECT * FROM stock_transfers
         WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0
         ${isPostgresActive() ? 'FOR UPDATE' : ''}`,
        [transferId, transferId, organizationId]
      );

      if (!transfer) throw new AppError(404, `Transfer not found: ${transferId}`);

      if (
        transfer.status === 'DISPATCHED' ||
        transfer.status === 'IN_TRANSIT' ||
        transfer.status === 'PARTIALLY_RECEIVED' ||
        transfer.status === 'RECEIVED' ||
        transfer.status === 'VARIANCE_REVIEW' ||
        transfer.status === 'CLOSED'
      ) {
        throw new AppError(
          409,
          `Cannot directly cancel transfer in ${transfer.status} status. Please use Return to Source transfer workflow.`
        );
      }

      await TransferAllocationService.releaseTransferAllocations(transfer.id, organizationId);

      const nowIso = new Date().toISOString();
      await dbMutate({
        table: 'stock_transfers',
        operation: 'UPDATE',
        data: {
          _local_id: transfer._local_id || transfer.id,
          status: 'CANCELLED',
          cancelled_by: cancelledBy,
          cancelled_at: nowIso,
          cancellation_reason: cancellationReason || 'Cancelled by user',
        },
      });

      await dbMutate({
        table: 'transfer_events',
        operation: 'INSERT',
        data: {
          id: uuidv4(),
          transfer_id: transfer.id,
          organization_id: organizationId,
          event_type: 'CANCELLED',
          from_status: transfer.status,
          to_status: 'CANCELLED',
          performed_by: cancelledBy,
          notes: `Cancelled: ${cancellationReason || 'User cancellation'}`,
        },
      });

      return (await this.getTransferById(transfer.id, organizationId))!;
    });
  }

  /**
   * Create an explicit Return Transfer if destination rejects shipment
   */
  static async createReturnTransfer(params: {
    originalTransferId: string;
    organizationId: string;
    reason: string;
    returnedBy: string;
    lines?: Array<{ medicineId: string; batchId: string; quantity: number }>;
  }): Promise<StockTransfer> {
    const { originalTransferId, organizationId, reason, returnedBy, lines } = params;

    const orig = await dbQueryOne<any>(
      `SELECT * FROM stock_transfers WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0`,
      [originalTransferId, originalTransferId, organizationId]
    );

    if (!orig) throw new AppError(404, `Original transfer not found: ${originalTransferId}`);

    const origItems = lines
      ? lines.map((l) => ({
          medicineId: l.medicineId,
          requestedQuantity: l.quantity,
        }))
      : (
          await dbQuery<any>(
            'SELECT medicine_id, requested_quantity FROM stock_transfer_items WHERE transfer_id = ? AND organization_id = ? AND _deleted = 0',
            [orig.id, organizationId]
          )
        ).map((i: any) => ({
          medicineId: i.medicine_id,
          requestedQuantity: Number(i.requested_quantity),
        }));

    return await this.createTransfer({
      organizationId,
      transferType: 'RETURN_TO_SOURCE',
      sourceLocationType: orig.destination_location_type,
      sourceLocationId: orig.destination_location_id,
      destinationLocationType: orig.source_location_type,
      destinationLocationId: orig.source_location_id,
      priority: 'HIGH',
      reason: 'MANUAL',
      requestedBy: returnedBy,
      notes: `Return against ${orig.transfer_number}. Reason: ${reason}`,
      items: origItems,
    });
  }

  /**
   * Get single transfer by ID with all populated details
   */
  static async getTransferById(id: string, organizationId: string): Promise<StockTransfer | null> {
    const row = await dbQueryOne<any>(
      `SELECT * FROM stock_transfers
       WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0`,
      [id, id, organizationId]
    );

    if (!row) return null;

    const [items, allocations, packages, receipts, variances, events] = await Promise.all([
      dbQuery<any>('SELECT * FROM stock_transfer_items WHERE transfer_id = ? AND _deleted = 0', [row.id]),
      dbQuery<any>('SELECT * FROM stock_transfer_batch_allocations WHERE transfer_id = ? AND _deleted = 0', [row.id]),
      dbQuery<any>('SELECT * FROM transfer_packages WHERE transfer_id = ? AND _deleted = 0', [row.id]),
      dbQuery<any>('SELECT * FROM transfer_receipts WHERE transfer_id = ? AND _deleted = 0', [row.id]),
      dbQuery<any>('SELECT * FROM transfer_variances WHERE transfer_id = ? AND _deleted = 0', [row.id]),
      dbQuery<any>('SELECT * FROM transfer_events WHERE transfer_id = ? ORDER BY created_at ASC', [row.id]),
    ]);

    return {
      ...row,
      total_items: Number(row.total_items || 0),
      total_quantity_requested: Number(row.total_quantity_requested || 0),
      total_quantity_dispatched: Number(row.total_quantity_dispatched || 0),
      total_quantity_received: Number(row.total_quantity_received || 0),
      total_value_paise: Number(row.total_value_paise || 0),
      package_count: Number(row.package_count || 0),
      is_cold_chain: Boolean(row.is_cold_chain),
      items: items.map((i) => ({
        ...i,
        conversion_factor: Number(i.conversion_factor || 1),
        requested_quantity: Number(i.requested_quantity || 0),
        base_quantity_requested: Number(i.base_quantity_requested || 0),
        allocated_quantity: Number(i.allocated_quantity || 0),
        picked_quantity: Number(i.picked_quantity || 0),
        dispatched_quantity: Number(i.dispatched_quantity || 0),
        received_quantity: Number(i.received_quantity || 0),
        damaged_quantity: Number(i.damaged_quantity || 0),
        short_quantity: Number(i.short_quantity || 0),
        excess_quantity: Number(i.excess_quantity || 0),
        rejected_quantity: Number(i.rejected_quantity || 0),
        unit_cost_paise: Number(i.unit_cost_paise || 0),
        total_value_paise: Number(i.total_value_paise || 0),
      })),
      allocations: allocations.map((a) => ({
        ...a,
        quantity_allocated: Number(a.quantity_allocated || 0),
        quantity_picked: Number(a.quantity_picked || 0),
        quantity_dispatched: Number(a.quantity_dispatched || 0),
        quantity_received: Number(a.quantity_received || 0),
        quantity_damaged: Number(a.quantity_damaged || 0),
        quantity_short: Number(a.quantity_short || 0),
        quantity_excess: Number(a.quantity_excess || 0),
        unit_cost_paise: Number(a.unit_cost_paise || 0),
        mrp_paise: Number(a.mrp_paise || 0),
        is_picked: Boolean(a.is_picked),
      })),
      packages: packages.map((p) => ({
        ...p,
        is_cold_chain: Boolean(p.is_cold_chain),
        package_number: Number(p.package_number || 1),
      })),
      receipts,
      variances: variances.map((v) => ({
        ...v,
        expected_quantity: Number(v.expected_quantity),
        actual_quantity: Number(v.actual_quantity),
        variance_quantity: Number(v.variance_quantity),
        unit_cost_paise: Number(v.unit_cost_paise),
        variance_value_paise: Number(v.variance_value_paise),
      })),
      events,
    };
  }

  /**
   * List paginated transfers with filters
   */
  static async listTransfers(params: {
    organizationId: string;
    status?: string;
    transferType?: string;
    priority?: string;
    sourceLocationId?: string;
    destinationLocationId?: string;
    search?: string;
    page?: number;
    limit?: number;
  }): Promise<{ data: StockTransfer[]; total: number }> {
    const {
      organizationId,
      status,
      transferType,
      priority,
      sourceLocationId,
      destinationLocationId,
      search,
      page = 1,
      limit = 50,
    } = params;

    const safeLimit = Math.min(Math.max(1, Number(limit) || 50), 100);
    const safePage = Math.max(1, Number(page) || 1);

    let whereClause = `WHERE organization_id = ? AND _deleted = 0`;
    const args: any[] = [organizationId];

    if (status) {
      whereClause += ` AND status = ?`;
      args.push(status);
    }
    if (transferType) {
      whereClause += ` AND transfer_type = ?`;
      args.push(transferType);
    }
    if (priority) {
      whereClause += ` AND priority = ?`;
      args.push(priority);
    }
    if (sourceLocationId) {
      whereClause += ` AND source_location_id = ?`;
      args.push(sourceLocationId);
    }
    if (destinationLocationId) {
      whereClause += ` AND destination_location_id = ?`;
      args.push(destinationLocationId);
    }
    if (search && search.trim()) {
      whereClause += ` AND (transfer_number LIKE ? OR source_name LIKE ? OR destination_name LIKE ?)`;
      const term = `%${search.trim()}%`;
      args.push(term, term, term);
    }

    const countRow = await dbQueryOne<any>(
      `SELECT COUNT(*) as total FROM stock_transfers ${whereClause}`,
      args
    );

    const offset = (safePage - 1) * safeLimit;
    const rows = await dbQuery<any>(
      `SELECT id FROM stock_transfers ${whereClause} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [...args, safeLimit, offset]
    );

    const data = await Promise.all(rows.map((r) => this.getTransferById(r.id, organizationId)));
    return {
      data: data.filter((t): t is StockTransfer => Boolean(t)),
      total: Number(countRow?.total || 0),
    };
  }
}
