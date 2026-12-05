// orderReservationService.ts — Concurrency-Safe Order Stock Reservation Engine
import { dbQuery, withDbTransaction } from '../../lib/repo';
import { InventoryReservationService } from '../inventory/inventoryReservationService';
import { InventoryAvailabilityService } from '../inventory/inventoryAvailabilityService';
import { AppError } from '../../lib/appError';

export interface OrderItemAllocation {
  orderItemId: string;
  medicineId: string;
  batchId: string;
  batchNumber: string;
  expiryDate: string;
  quantityAllocated: number;
  reservationId: string;
}

export class OrderReservationService {
  /** Default reservation duration in minutes (120 mins = 2 hours) */
  static readonly DEFAULT_HOLD_MINUTES = 120;

  /**
   * Reserve stock across FEFO batches for an order's items at a specific store
   */
  static async reserveOrderStock(params: {
    orderId: string;
    organizationId: string;
    storeId: string;
    items: Array<{
      orderItemId: string;
      medicineId: string;
      baseQuantity: number;
    }>;
    holdDurationMinutes?: number;
    createdBy?: string;
  }): Promise<OrderItemAllocation[]> {
    const {
      orderId,
      organizationId,
      storeId,
      items,
      holdDurationMinutes = this.DEFAULT_HOLD_MINUTES,
      createdBy = 'SYSTEM',
    } = params;

    const allocations: OrderItemAllocation[] = [];

    // Run inside an atomic transaction to ensure all or nothing reservation
    await withDbTransaction(async () => {
      for (const item of items) {
        let remainingToReserve = item.baseQuantity;

        // Query available non-expired sellable batches for this medicine in FEFO order
        const avail = await InventoryAvailabilityService.getAvailability({
          organizationId,
          medicineId: item.medicineId,
          locationType: 'STORE',
          storeId,
        });

        if (avail.totalAvailable < remainingToReserve) {
          throw new AppError(
            409,
            `Insufficient stock to reserve '${avail.medicineName}'. Required ${remainingToReserve}, but only ${avail.totalAvailable} available at Store.`,
            'INSUFFICIENT_AVAILABLE_STOCK'
          );
        }

        // Allocate across sellable batches in strict FEFO order
        for (const batch of avail.sellableBatches) {
          if (remainingToReserve <= 0) break;

          const allocQty = Math.min(remainingToReserve, batch.quantityAvailable);
          if (allocQty <= 0) continue;

          // Create authoritative reservation in Task 5 engine
          const res = await InventoryReservationService.createReservation({
            organizationId,
            locationType: 'STORE',
            storeId,
            medicineId: item.medicineId,
            batchId: batch.batchId,
            quantity: allocQty,
            sourceType: 'ORDER',
            sourceId: orderId,
            durationMinutes: holdDurationMinutes,
            createdBy,
          });

          allocations.push({
            orderItemId: item.orderItemId,
            medicineId: item.medicineId,
            batchId: batch.batchId,
            batchNumber: batch.batchNumber,
            expiryDate: batch.expiryDate,
            quantityAllocated: allocQty,
            reservationId: res.id,
          });

          remainingToReserve -= allocQty;
        }

        if (remainingToReserve > 0) {
          throw new AppError(
            409,
            `Could not satisfy full FEFO allocation for '${avail.medicineName}'. ${remainingToReserve} units unallocated.`,
            'BATCH_ALLOCATION_SHORTAGE'
          );
        }
      }
    });

    return allocations;
  }

  /**
   * Get all reservations associated with an order
   */
  static async getOrderReservations(orderId: string, organizationId?: string): Promise<any[]> {
    return dbQuery(
      `SELECT * FROM inventory_reservations WHERE source_id = ?${organizationId ? ' AND organization_id = ?' : ''}`,
      organizationId ? [orderId, organizationId] : [orderId]
    );
  }

  /**
   * Release all active reservations associated with an order
   */
  static async releaseOrderReservations(orderId: string, organizationId: string): Promise<void> {
    const rows = await dbQuery<{ id: string }>(
      `SELECT id FROM inventory_reservations 
       WHERE source_id = ? AND organization_id = ? AND status = 'ACTIVE'`,
      [orderId, organizationId]
    );

    for (const r of rows) {
      await InventoryReservationService.releaseReservation(r.id, organizationId);
    }
  }

  /**
   * Consume all active reservations associated with an order (called during final sale completion)
   */
  static async consumeOrderReservations(orderId: string, organizationId: string): Promise<void> {
    const rows = await dbQuery<{ id: string }>(
      `SELECT id FROM inventory_reservations 
       WHERE source_id = ? AND organization_id = ? AND status = 'ACTIVE'`,
      [orderId, organizationId]
    );

    for (const r of rows) {
      await InventoryReservationService.consumeReservation(r.id, organizationId);
    }
  }
}
