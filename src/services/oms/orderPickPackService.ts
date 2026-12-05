// orderPickPackService.ts — Store Pick & Pack Operations Engine
import crypto from 'crypto';
import { dbExecute, dbMutate, dbQuery, dbQueryOne, isPostgresActive, joinIdOrLocal, withDbTransaction } from '../../lib/repo';
import { v4 as uuidv4 } from 'uuid';
import { OrderStateMachine } from './orderStateMachine';
import { OrderEventService } from './orderEventService';
import { InventoryReservationService } from '../inventory/inventoryReservationService';
import { InventoryAvailabilityService } from '../inventory/inventoryAvailabilityService';
import { OrderPackage } from '../../domain/orderTypes';
import { AppError } from '../../lib/appError';

export interface PickQueueItem {
  orderId: string;
  orderNumber: string;
  fulfilmentId: string;
  customerName: string;
  fulfilmentType: string;
  status: string;
  priority: string;
  prescriptionStatus: string;
  totalItems: number;
  totalQuantity: number;
  placedAt: string;
  isColdChain: boolean;
}

export class OrderPickPackService {
  /**
   * Get store picking queue prioritized by urgency, SLA, and prescription ready state
   */
  static async getStorePickQueue(params: {
    organizationId: string;
    storeId: string;
  }): Promise<PickQueueItem[]> {
    const { organizationId, storeId } = params;

    const rows = await dbQuery<any>(
      `SELECT o.id as order_id, o.order_number, of.id as fulfilment_id, c.name as customer_name,
              o.fulfilment_type, o.status, o.priority, o.prescription_status, o.placed_at,
              (SELECT COUNT(*) FROM order_items WHERE order_id = o.id AND _deleted = 0) as total_items,
              (SELECT SUM(requested_quantity) FROM order_items WHERE order_id = o.id AND _deleted = 0) as total_quantity,
              EXISTS(SELECT 1 FROM order_items oi JOIN medicines m ON ${joinIdOrLocal('oi.medicine_id', 'm.id', 'm._local_id')} WHERE oi.order_id = o.id AND m.cold_chain_required = 1) as is_cold_chain
       FROM orders o
       JOIN order_fulfilments of ON (o.id = of.order_id)
       JOIN customers c ON ${joinIdOrLocal('o.customer_id', 'c.id', 'c._local_id')}
       WHERE o.organization_id = ? AND of.store_id = ? 
         AND o.status IN ('CONFIRMED', 'INVENTORY_RESERVED', 'PICKING', 'PARTIALLY_FULFILLED')
         AND o._deleted = 0
       ORDER BY 
         CASE o.priority 
           WHEN 'CRITICAL' THEN 1 
           WHEN 'URGENT' THEN 2 
           WHEN 'HIGH' THEN 3 
           ELSE 4 
         END ASC,
         o.placed_at ASC`,
      [organizationId, storeId]
    );

    return rows.map(r => ({
      orderId: r.order_id,
      orderNumber: r.order_number,
      fulfilmentId: r.fulfilment_id,
      customerName: r.customer_name || 'Customer',
      fulfilmentType: r.fulfilment_type,
      status: r.status,
      priority: r.priority,
      prescriptionStatus: r.prescription_status,
      totalItems: Number(r.total_items || 0),
      totalQuantity: Number(r.total_quantity || 0),
      placedAt: r.placed_at instanceof Date ? r.placed_at.toISOString() : r.placed_at,
      isColdChain: Boolean(r.is_cold_chain),
    }));
  }

  /**
   * Start picking an order
   */
  static async startPicking(params: {
    orderId: string;
    organizationId: string;
    pickerUserId: string;
    pickerName?: string;
  }): Promise<void> {
    const { orderId, organizationId, pickerUserId, pickerName = 'Staff' } = params;

    await withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const order = await dbQueryOne<any>(
        `SELECT * FROM orders WHERE id = ? AND organization_id = ? AND _deleted = 0${lockSuffix}`,
        [orderId, organizationId]
      );

      if (!order) {
        throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');
      }

      if (order.prescription_status === 'PENDING_REVIEW' || order.prescription_status === 'REJECTED') {
        throw new AppError(
          400,
          'Cannot start picking: Prescription verification is not complete',
          'PRESCRIPTION_PENDING_REVIEW'
        );
      }

      OrderStateMachine.validateOrderTransition(order.status, 'PICKING');

      const nowIso = new Date().toISOString();

      await dbMutate({
        table: 'orders',
        operation: 'UPDATE',
        data: {
          id: orderId,
          status: 'PICKING',
          fulfilment_status: 'PICKING',
          updated_at: nowIso,
        },
        whereScope: { organization_id: organizationId },
      });

      await dbExecute(
        `UPDATE order_fulfilments 
         SET status = 'PICKING', pick_started_at = ?, updated_at = ?, _updated_at = ?
         WHERE order_id = ? AND organization_id = ?`,
        [nowIso, nowIso, nowIso, orderId, organizationId]
      );

      await dbExecute(
        `UPDATE order_items 
         SET status = 'PICKING', updated_at = ?, _updated_at = ?
         WHERE order_id = ? AND organization_id = ? AND status IN ('CONFIRMED', 'RESERVED')`,
        [nowIso, nowIso, orderId, organizationId]
      );

      await OrderEventService.logEvent({
        orderId,
        organizationId,
        eventType: 'PICK_STARTED',
        fromStatus: order.status,
        toStatus: 'PICKING',
        actorId: pickerUserId,
        actorName: pickerName,
        notes: `Picking started by ${pickerName}`,
      });
    });
  }

  /**
   * Scan barcode and pick item
   */
  static async pickItem(params: {
    orderId: string;
    orderItemId: string;
    organizationId: string;
    scannedBarcode: string;
    pickedQuantity: number;
    pickedBatchId?: string | null;
    pickerUserId: string;
  }): Promise<{ success: boolean; pickedQuantity: number; fulfilledQuantity: number; itemStatus: string }> {
    const {
      orderId,
      orderItemId,
      organizationId,
      scannedBarcode,
      pickedQuantity,
      pickedBatchId = null,
      pickerUserId,
    } = params;

    return withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const order = await dbQueryOne<any>(
        `SELECT * FROM orders WHERE id = ? AND organization_id = ? AND _deleted = 0${lockSuffix}`,
        [orderId, organizationId]
      );
      if (!order) {
        throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');
      }
      if (order.prescription_status === 'PENDING_REVIEW' || order.prescription_status === 'REJECTED') {
        throw new AppError(400, 'Cannot pick item while prescription is unverified or rejected', 'PRESCRIPTION_NOT_VERIFIED');
      }

      const item = await dbQueryOne<any>(
        `SELECT * FROM order_items WHERE id = ? AND order_id = ? AND organization_id = ? AND _deleted = 0${lockSuffix}`,
        [orderItemId, orderId, organizationId]
      );

      if (!item) {
        throw new AppError(404, 'Order item not found', 'ITEM_NOT_FOUND');
      }

      if (!Number.isInteger(pickedQuantity) || pickedQuantity <= 0 || pickedQuantity > Number(item.requested_quantity || 0)) {
        throw new AppError(400, 'Picked quantity must be between 1 and requested quantity', 'INVALID_PICK_QUANTITY');
      }

      // 1. Barcode Verification: Scanned barcode must match item or product barcodes
      const medRow = await dbQueryOne<any>(
        'SELECT * FROM medicines WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0',
        [item.medicine_id, item.medicine_id, organizationId]
      );

      const cleanBarcode = String(scannedBarcode || '').trim();
      const barcodeRow = await dbQueryOne(
        'SELECT 1 FROM product_barcodes WHERE medicine_id = ? AND organization_id = ? AND barcode = ? AND _deleted = 0',
        [item.medicine_id, organizationId, cleanBarcode]
      );
      const batchScanRow = await dbQueryOne(
        'SELECT 1 FROM medicine_batches WHERE medicine_id = ? AND organization_id = ? AND (batch_number = ? OR id = ?) AND _deleted = 0',
        [item.medicine_id, organizationId, cleanBarcode, cleanBarcode]
      );

      const matchesBarcode =
        (medRow?.primary_barcode && medRow.primary_barcode === cleanBarcode) ||
        (medRow?.name && medRow.name.toLowerCase() === cleanBarcode.toLowerCase()) ||
        Boolean(barcodeRow) ||
        Boolean(batchScanRow);

      if (!matchesBarcode) {
        throw new AppError(
          400,
          `Scanned barcode '${scannedBarcode}' does not match expected medicine '${item.medicine_name}'`,
          'WRONG_BARCODE_SCANNED'
        );
      }

      // 2. Batch Validation & Multi-Batch Reservation Alignment
      const allocRows = await dbQuery<any>(
        `SELECT * FROM order_fulfilment_items WHERE order_item_id = ? AND organization_id = ? AND _deleted = 0 ORDER BY created_at ASC, id ASC${lockSuffix}`,
        [orderItemId, organizationId]
      );
      const allocRow = allocRows[0] || null;
      let targetBatchId = pickedBatchId || allocRow?.batch_id || null;

      if (targetBatchId) {
        const batchRow = await dbQueryOne<any>(
          'SELECT * FROM medicine_batches WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0',
          [targetBatchId, targetBatchId, organizationId]
        );

        if (!batchRow || batchRow.medicine_id !== item.medicine_id) {
          throw new AppError(400, 'Selected batch does not match expected medicine in organization', 'INVALID_BATCH');
        }
        if (batchRow.is_disposed) {
          throw new AppError(400, `Batch ${batchRow.batch_number} is disposed and cannot be picked`, 'BATCH_DISPOSED');
        }
        if (batchRow.is_recalled) {
          throw new AppError(400, `Batch ${batchRow.batch_number} is recalled and cannot be picked`, 'BATCH_RECALLED');
        }
        if (batchRow.expiry_date && new Date(batchRow.expiry_date) <= new Date()) {
          throw new AppError(400, `Batch ${batchRow.batch_number} is expired (${batchRow.expiry_date}) and cannot be picked`, 'BATCH_EXPIRED');
        }

        const recallRow = await dbQueryOne<{ reason: string }>(
          `SELECT r.reason FROM product_recalls r 
           WHERE r.organization_id = ? AND r.batch_id = ? AND r.status = 'ACTIVE' AND r._deleted = 0`,
          [organizationId, targetBatchId]
        );

        if (recallRow) {
          throw new AppError(
            400,
            `Batch is under statutory active recall: ${recallRow.reason}. Picking blocked.`,
            'BATCH_RECALLED'
          );
        }

        // If picker explicitly selected a single batch overriding multi-batch allocations, swap cleanly
        if (pickedBatchId && allocRow && (allocRows.length > 1 || pickedBatchId !== allocRow.batch_id)) {
          const storeId = order.fulfilment_store_id || order.requested_store_id;
          for (const ar of allocRows) {
            if (ar.reservation_id) {
              await InventoryReservationService.releaseReservation(ar.reservation_id, organizationId);
            }
          }
          if (storeId) {
            const avail = await InventoryAvailabilityService.getAvailability({
              organizationId,
              medicineId: item.medicine_id,
              locationType: 'STORE',
              storeId,
            });
            const pickedBatchAvail = avail.sellableBatches.find(b => b.batchId === pickedBatchId);
            if (!pickedBatchAvail || pickedBatchAvail.quantityAvailable < pickedQuantity) {
              throw new AppError(409, 'Picked batch does not have sufficient available stock', 'INSUFFICIENT_BATCH_STOCK');
            }
            const newRes = await InventoryReservationService.createReservation({
              organizationId,
              locationType: 'STORE',
              storeId,
              medicineId: item.medicine_id,
              batchId: pickedBatchId,
              quantity: pickedQuantity,
              sourceType: 'ORDER',
              sourceId: orderId,
              createdBy: pickerUserId,
            });
            await dbExecute(
              `UPDATE order_fulfilment_items SET batch_id = ?, reservation_id = ?, quantity_allocated = ?, quantity_picked = ?, status = 'PICKED' WHERE id = ?`,
              [pickedBatchId, newRes.id, pickedQuantity, pickedQuantity, allocRow.id]
            );
            for (const extraAr of allocRows.slice(1)) {
              await dbExecute(
                `UPDATE order_fulfilment_items SET quantity_allocated = 0, quantity_picked = 0, reservation_id = NULL, status = 'CANCELLED' WHERE id = ?`,
                [extraAr.id]
              );
            }
          }
        }
      }

      const nowIso = new Date().toISOString();

      if (!(pickedBatchId && allocRow && (allocRows.length > 1 || pickedBatchId !== allocRow.batch_id))) {
        let remainingToPick = pickedQuantity;
        for (let idx = 0; idx < allocRows.length; idx++) {
          const ar = allocRows[idx];
          const isLast = idx === allocRows.length - 1;
          const maxForAlloc = Number(ar.quantity_allocated || 0);
          const pickForAlloc = isLast ? Math.max(0, remainingToPick) : Math.min(remainingToPick, maxForAlloc);
          remainingToPick = Math.max(0, remainingToPick - pickForAlloc);
          await dbExecute(
            `UPDATE order_fulfilment_items
             SET quantity_picked = ?, status = ?, updated_at = ?, _updated_at = ?
             WHERE id = ? AND organization_id = ?`,
            [pickForAlloc, pickForAlloc > 0 ? 'PICKED' : 'CANCELLED', nowIso, nowIso, ar.id, organizationId]
          );
        }
      }

      const isFullPick = pickedQuantity >= Number(item.requested_quantity);
      await dbExecute(
        `UPDATE order_items 
         SET fulfilled_quantity = ?, status = ?, updated_at = ?, _updated_at = ?
         WHERE id = ? AND organization_id = ?`,
        [pickedQuantity, isFullPick ? 'PICKED' : 'PARTIALLY_FULFILLED', nowIso, nowIso, orderItemId, organizationId]
      );

      await OrderEventService.logEvent({
        orderId,
        organizationId,
        eventType: 'ITEM_PICKED',
        actorId: pickerUserId,
        details: {
          orderItemId,
          medicineId: item.medicine_id,
          medicineName: item.medicine_name,
          quantity: pickedQuantity,
          batchId: targetBatchId,
        },
      });

      return {
        success: true,
        pickedQuantity,
        fulfilledQuantity: pickedQuantity,
        itemStatus: isFullPick ? 'PICKED' : 'PARTIALLY_FULFILLED',
      };
    });
  }

  /**
   * Record pick shortage
   */
  static async recordShortage(params: {
    orderId: string;
    orderItemId: string;
    organizationId: string;
    foundQuantity: number;
    reason?: string;
    pickerUserId: string;
  }): Promise<{ shortageQuantity: number }> {
    const { orderId, orderItemId, organizationId, foundQuantity, reason = 'PHYSICAL_SHORTAGE', pickerUserId } = params;

    return withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const item = await dbQueryOne<any>(
        `SELECT * FROM order_items WHERE id = ? AND order_id = ? AND organization_id = ? AND _deleted = 0${lockSuffix}`,
        [orderItemId, orderId, organizationId]
      );

      if (!item) {
        throw new AppError(404, 'Order item not found', 'ITEM_NOT_FOUND');
      }

      const reqQty = Number(item.requested_quantity || 1);
      if (!Number.isFinite(foundQuantity) || foundQuantity < 0 || foundQuantity > reqQty) {
        throw new AppError(400, 'foundQuantity must be between 0 and requested quantity', 'INVALID_SHORTAGE_QTY');
      }

      const shortQty = Math.max(0, reqQty - foundQuantity);
      const nowIso = new Date().toISOString();

      await dbExecute(
        `UPDATE order_items 
         SET fulfilled_quantity = ?, cancelled_quantity = ?, status = 'PARTIALLY_FULFILLED', updated_at = ?, _updated_at = ?
         WHERE id = ? AND organization_id = ?`,
        [foundQuantity, shortQty, nowIso, nowIso, orderItemId, organizationId]
      );

      // Release excess reservation if allocation exists
      const allocs = await dbQuery<any>(
        `SELECT * FROM order_fulfilment_items WHERE order_item_id = ? AND organization_id = ? AND _deleted = 0`,
        [orderItemId, organizationId]
      );
      if (shortQty > 0 && allocs.length > 0 && foundQuantity === 0) {
        for (const al of allocs) {
          if (al.reservation_id) {
            await InventoryReservationService.releaseReservation(al.reservation_id, organizationId);
          }
        }
      }

      await dbExecute(
        `UPDATE order_fulfilment_items 
         SET quantity_picked = ?, status = 'PARTIALLY_FULFILLED', notes = ?, updated_at = ?, _updated_at = ?
         WHERE order_item_id = ? AND organization_id = ?`,
        [foundQuantity, `Shortage reported: found ${foundQuantity}/${reqQty}. Reason: ${reason}`, nowIso, nowIso, orderItemId, organizationId]
      );

      await OrderEventService.logEvent({
        orderId,
        organizationId,
        eventType: 'PICK_SHORTAGE',
        actorId: pickerUserId,
        details: {
          orderItemId,
          medicineName: item.medicine_name,
          requestedQuantity: reqQty,
          foundQuantity,
          shortQuantity: shortQty,
          reason,
        },
        notes: `Shortage of ${shortQty} units for ${item.medicine_name}`,
      });

      return { shortageQuantity: shortQty };
    });
  }

  /**
   * Pack order items into physical package container and mark READY
   */
  static async packOrder(params: {
    orderId: string;
    organizationId: string;
    packedByUserId: string;
    packedByName?: string;
    specialInstructions?: string;
  }): Promise<OrderPackage> {
    const {
      orderId,
      organizationId,
      packedByUserId,
      packedByName = 'Staff',
      specialInstructions = '',
    } = params;

    return withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const order = await dbQueryOne<any>(
        `SELECT * FROM orders WHERE id = ? AND organization_id = ? AND _deleted = 0${lockSuffix}`,
        [orderId, organizationId]
      );

      if (!order) {
        throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');
      }

      if (order.prescription_status === 'PENDING_REVIEW' || order.prescription_status === 'REJECTED') {
        throw new AppError(
          400,
          `Cannot pack order: Prescription status is '${order.prescription_status}'`,
          'PRESCRIPTION_NOT_VERIFIED'
        );
      }

      const fulfilment = await dbQueryOne<any>(
        'SELECT * FROM order_fulfilments WHERE order_id = ? AND organization_id = ?',
        [orderId, organizationId]
      );

      const items = await dbQuery<any>(
        'SELECT * FROM order_items WHERE order_id = ? AND _deleted = 0',
        [orderId]
      );

      // Identify cold chain and prescription requirements in batch
      const medIds = Array.from(new Set(items.map(it => it.medicine_id).filter(Boolean)));
      let isColdChain = false;
      let isPrescriptionRequired = items.some(it => Boolean(it.prescription_required));
      if (medIds.length > 0) {
        const meds = await dbQuery<{ cold_chain_required?: number | boolean; prescription_required?: number | boolean }>(
          `SELECT cold_chain_required, prescription_required FROM medicines WHERE (id IN (${medIds.map(() => '?').join(',')}) OR _local_id IN (${medIds.map(() => '?').join(',')})) AND organization_id = ?`,
          [...medIds, ...medIds, organizationId]
        );
        if (meds.some(m => Boolean(m.cold_chain_required))) isColdChain = true;
        if (meds.some(m => Boolean(m.prescription_required))) isPrescriptionRequired = true;
      }

      const packageId = uuidv4();
      const packageNumber = 1;
      const packageLabel = `PKG-${order.order_number}-${packageNumber}`;
      const nowIso = new Date().toISOString();
      const sealNumber = `SEAL-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

      const pkgRecord = await dbMutate({
        table: 'order_packages',
        operation: 'INSERT',
        data: {
          id: packageId,
          _local_id: packageId,
          order_id: orderId,
          fulfilment_id: fulfilment ? (fulfilment.id || fulfilment._local_id) : null,
          organization_id: organizationId,
          package_number: packageNumber,
          package_label: packageLabel,
          package_type: isColdChain ? 'INSULATED_COLD_BOX' : 'BOX',
          is_cold_chain: isColdChain ? 1 : 0,
          is_prescription_required: isPrescriptionRequired ? 1 : 0,
          packed_by: packedByUserId,
          packed_at: nowIso,
          special_instructions: specialInstructions || (isColdChain ? 'MAINTAIN 2°C - 8°C TEMPERATURE' : ''),
          seal_number: sealNumber,
          weight_kg: 0.5,
        },
      });

      // Populate order_package_items (supports multi-batch allocations)
      for (const it of items) {
        const allocRows = await dbQuery<any>(
          `SELECT batch_id, quantity_picked, quantity_allocated FROM order_fulfilment_items
           WHERE order_item_id = ? AND organization_id = ? AND _deleted = 0 AND status != 'CANCELLED'`,
          [it.id, organizationId]
        );

        const activeAllocs = allocRows.filter((ar) => Number(ar.quantity_picked ?? ar.quantity_allocated ?? 0) > 0);
        if (activeAllocs.length > 0) {
          for (const ar of activeAllocs) {
            const pkgItemId = uuidv4();
            const pkgQty = ar.quantity_picked != null && Number(ar.quantity_picked) > 0
              ? Number(ar.quantity_picked)
              : Number(it.fulfilled_quantity || ar.quantity_allocated || it.requested_quantity);
            await dbMutate({
              table: 'order_package_items',
              operation: 'INSERT',
              data: {
                id: pkgItemId,
                _local_id: pkgItemId,
                package_id: packageId,
                order_id: orderId,
                fulfilment_id: fulfilment ? (fulfilment.id || fulfilment._local_id) : null,
                order_item_id: it.id,
                medicine_id: it.medicine_id,
                batch_id: ar.batch_id || null,
                quantity: pkgQty,
              },
            });
          }
        } else {
          const pkgItemId = uuidv4();
          const pkgQty = Number(it.fulfilled_quantity || it.requested_quantity);
          await dbMutate({
            table: 'order_package_items',
            operation: 'INSERT',
            data: {
              id: pkgItemId,
              _local_id: pkgItemId,
              package_id: packageId,
              order_id: orderId,
              fulfilment_id: fulfilment ? (fulfilment.id || fulfilment._local_id) : null,
              order_item_id: it.id,
              medicine_id: it.medicine_id,
              batch_id: null,
              quantity: pkgQty,
            },
          });
        }
      }

      // Determine target ready status
      const targetStatus = order.fulfilment_type === 'HOME_DELIVERY' ? 'READY_FOR_DISPATCH' : 'READY_FOR_PICKUP';

      await dbMutate({
        table: 'orders',
        operation: 'UPDATE',
        data: {
          id: orderId,
          status: targetStatus,
          fulfilment_status: 'READY',
          ready_at: nowIso,
          updated_at: nowIso,
        },
        whereScope: { organization_id: organizationId },
      });

      await dbExecute(
        `UPDATE order_fulfilments 
         SET status = 'READY', packed_at = ?, ready_at = ?, updated_at = ?, _updated_at = ?
         WHERE order_id = ? AND organization_id = ?`,
        [nowIso, nowIso, nowIso, nowIso, orderId, organizationId]
      );

      await OrderEventService.logEvent({
        orderId,
        fulfilmentId: fulfilment?.id || null,
        organizationId,
        eventType: 'PACKED',
        fromStatus: order.status,
        toStatus: targetStatus,
        actorId: packedByUserId,
        actorName: packedByName,
        details: {
          packageLabel,
          isColdChain,
          isPrescriptionRequired,
        },
        notes: `Package ${packageLabel} assembled and marked ${targetStatus}`,
      });

      return {
        id: packageId,
        order_id: orderId,
        fulfilment_id: fulfilment?.id || null,
        organization_id: organizationId,
        package_number: packageNumber,
        package_label: packageLabel,
        package_type: isColdChain ? 'INSULATED_COLD_BOX' : 'BOX',
        is_cold_chain: isColdChain ? 1 : 0,
        is_prescription_required: isPrescriptionRequired ? 1 : 0,
        packed_by: packedByUserId,
        packed_at: nowIso,
        special_instructions: specialInstructions,
        seal_number: pkgRecord.seal_number,
        weight_kg: 0.5,
      };
    });
  }
}
