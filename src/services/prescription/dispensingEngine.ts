import { dbQuery, dbQueryOne, dbMutate, isPostgresActive, withDbTransaction } from '../../lib/repo';
import { AppError } from '../../lib/appError';
import { DispensingEvent, RefillEligibility } from '../../domain/prescriptionTypes';
import { PrescriptionService } from './prescriptionService';
import { v4 as uuidv4 } from 'uuid';

export interface DispensingValidationResult {
  allowed: boolean;
  prescribedQuantity: number;
  alreadyDispensedQuantity: number;
  remainingAllowedQuantity: number;
  requestedQuantity: number;
  errorMessage?: string;
}

export class DispensingEngine {
  static async validateDispensing(params: {
    prescriptionId: string;
    prescriptionItemId: string;
    requestedQuantity: number;
    organizationId?: string;
    productId?: string;
  }): Promise<DispensingValidationResult> {
    const { prescriptionId, prescriptionItemId, requestedQuantity, organizationId, productId } = params;

    const rx = await PrescriptionService.getPrescriptionById(prescriptionId, organizationId);
    if (!rx) {
      return {
        allowed: false,
        prescribedQuantity: 0,
        alreadyDispensedQuantity: 0,
        remainingAllowedQuantity: 0,
        requestedQuantity,
        errorMessage: 'Prescription not found',
      };
    }

    if (rx.status === 'REJECTED' || rx.status === 'CANCELLED' || rx.status === 'EXPIRED') {
      return {
        allowed: false,
        prescribedQuantity: 0,
        alreadyDispensedQuantity: 0,
        remainingAllowedQuantity: 0,
        requestedQuantity,
        errorMessage: `Prescription status '${rx.status}' does not allow dispensing`,
      };
    }

    if (rx.verification_status !== 'VERIFIED') {
      return {
        allowed: false,
        prescribedQuantity: 0,
        alreadyDispensedQuantity: 0,
        remainingAllowedQuantity: 0,
        requestedQuantity,
        errorMessage: 'Prescription must be verified by a pharmacist before dispensing',
      };
    }

    const nowMs = Date.now();
    if (rx.valid_from && new Date(rx.valid_from).getTime() > nowMs) {
      return {
        allowed: false,
        prescribedQuantity: 0,
        alreadyDispensedQuantity: 0,
        remainingAllowedQuantity: 0,
        requestedQuantity,
        errorMessage: 'Prescription is not yet valid for dispensing',
      };
    }

    if (rx.valid_until && new Date(rx.valid_until).getTime() < nowMs) {
      return {
        allowed: false,
        prescribedQuantity: 0,
        alreadyDispensedQuantity: 0,
        remainingAllowedQuantity: 0,
        requestedQuantity,
        errorMessage: 'Prescription has expired',
      };
    }

    const itemRow = await dbQueryOne<any>(
      'SELECT * FROM prescription_items WHERE (id = ? OR _local_id = ?) AND prescription_id = ? AND _deleted = 0',
      [prescriptionItemId, prescriptionItemId, rx.id || rx._local_id]
    );

    if (!itemRow) {
      return {
        allowed: false,
        prescribedQuantity: 0,
        alreadyDispensedQuantity: 0,
        remainingAllowedQuantity: 0,
        requestedQuantity,
        errorMessage: 'Prescription item line not found',
      };
    }

    const prescribedQuantity = Number(itemRow.prescribed_quantity || 0);
    const alreadyDispensedQuantity = Number(itemRow.dispensed_quantity || 0);
    const repeatsAuthorized = Number(itemRow.repeats_authorized || 0);

    if (
      productId &&
      itemRow.matched_product_id &&
      itemRow.matched_product_id !== productId &&
      !Boolean(itemRow.substitution_allowed)
    ) {
      return {
        allowed: false,
        prescribedQuantity,
        alreadyDispensedQuantity,
        remainingAllowedQuantity: Math.max(0, prescribedQuantity * (1 + repeatsAuthorized) - alreadyDispensedQuantity),
        requestedQuantity,
        errorMessage: 'Product substitution is not allowed for this prescription item',
      };
    }

    // Total authorized quantity across all repeats
    const totalAllowedQuantity = prescribedQuantity * (1 + repeatsAuthorized);
    const remainingAllowedQuantity = Math.max(0, totalAllowedQuantity - alreadyDispensedQuantity);

    if (
      alreadyDispensedQuantity + requestedQuantity > prescribedQuantity &&
      itemRow.repeats_valid_until &&
      new Date(itemRow.repeats_valid_until).getTime() < nowMs
    ) {
      return {
        allowed: false,
        prescribedQuantity,
        alreadyDispensedQuantity,
        remainingAllowedQuantity: Math.max(0, prescribedQuantity - alreadyDispensedQuantity),
        requestedQuantity,
        errorMessage: 'Prescription refill window has expired',
      };
    }

    if (requestedQuantity <= 0) {
      return {
        allowed: false,
        prescribedQuantity,
        alreadyDispensedQuantity,
        remainingAllowedQuantity,
        requestedQuantity,
        errorMessage: 'Requested quantity must be greater than zero',
      };
    }

    if (alreadyDispensedQuantity + requestedQuantity > totalAllowedQuantity) {
      return {
        allowed: false,
        prescribedQuantity,
        alreadyDispensedQuantity,
        remainingAllowedQuantity,
        requestedQuantity,
        errorMessage: `Dispensing limit exceeded. Requested: ${requestedQuantity}, Already Dispensed: ${alreadyDispensedQuantity}, Total Allowed: ${totalAllowedQuantity}`,
      };
    }

    const repeatIntervalDays = Number(itemRow.repeat_interval_days || 0);
    if (repeatIntervalDays > 0 && alreadyDispensedQuantity >= prescribedQuantity) {
      const lastEvent = await dbQueryOne<{ dispensed_at: string }>(
        'SELECT dispensed_at FROM dispensing_events WHERE prescription_item_id = ? AND _deleted = 0 ORDER BY dispensed_at DESC LIMIT 1',
        [itemRow.id || itemRow._local_id]
      );
      if (lastEvent?.dispensed_at) {
        const nextAllowedMs = new Date(lastEvent.dispensed_at).getTime() + repeatIntervalDays * 86400000;
        if (nowMs < nextAllowedMs) {
          return {
            allowed: false,
            prescribedQuantity,
            alreadyDispensedQuantity,
            remainingAllowedQuantity,
            requestedQuantity,
            errorMessage: `Early refill blocked: minimum repeat interval of ${repeatIntervalDays} days not met (next eligible after ${new Date(nextAllowedMs).toISOString().slice(0, 10)})`,
          };
        }
      }
    }

    return {
      allowed: true,
      prescribedQuantity,
      alreadyDispensedQuantity,
      remainingAllowedQuantity,
      requestedQuantity,
    };
  }

  static async recordDispensing(params: {
    organizationId: string;
    storeId: string;
    terminalId?: string | null;
    prescriptionId: string;
    prescriptionItemId: string;
    saleId?: string | null;
    saleItemId?: string | null;
    productId: string;
    batchId: string;
    quantityDispensed: number;
    baseUnitQuantity?: number;
    dispensedBy: string;
  }): Promise<DispensingEvent> {
    const {
      organizationId,
      storeId,
      terminalId = null,
      prescriptionId,
      prescriptionItemId,
      saleId = null,
      saleItemId = null,
      productId,
      batchId,
      quantityDispensed,
      baseUnitQuantity = 1,
      dispensedBy,
    } = params;

    return withDbTransaction(async () => {
      if (isPostgresActive()) {
        await dbQueryOne(
          'SELECT id FROM prescriptions WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0 FOR UPDATE',
          [prescriptionId, prescriptionId, organizationId]
        );
        await dbQueryOne(
          'SELECT id FROM prescription_items WHERE (id = ? OR _local_id = ?) AND _deleted = 0 FOR UPDATE',
          [prescriptionItemId, prescriptionItemId]
        );
      }

      // Strict validation check under row lock
      const validation = await this.validateDispensing({
        prescriptionId,
        prescriptionItemId,
        requestedQuantity: quantityDispensed,
        organizationId,
        productId,
      });

      if (!validation.allowed) {
        throw new AppError(400, validation.errorMessage || 'Invalid dispensing request', 'DISPENSING_VALIDATION_FAILED');
      }

      // Guarantee canonical rx.id is persisted regardless of _local_id input
      const canonicalRxId = (await PrescriptionService.getPrescriptionById(prescriptionId, organizationId))?.id || prescriptionId;

      const itemRow = await dbQueryOne<any>(
        'SELECT * FROM prescription_items WHERE (id = ? OR _local_id = ?) AND prescription_id = ? AND _deleted = 0',
        [prescriptionItemId, prescriptionItemId, canonicalRxId]
      );
      if (!itemRow) {
        throw new AppError(404, 'Prescription item not found', 'RX_ITEM_NOT_FOUND');
      }

      const iId = itemRow.id || itemRow._local_id;
      const newDispensedQty = Number(itemRow.dispensed_quantity || 0) + quantityDispensed;
      const prescribedQty = Math.max(1, Number(itemRow.prescribed_quantity || 1));
      const repeatsAuth = Number(itemRow.repeats_authorized || 0);
      // Initial fill up to prescribedQty counts as 0 repeats used; crossing into each repeat increments repeats_used
      const newRepeatsUsed = Math.min(repeatsAuth, Math.max(0, Math.ceil(newDispensedQty / prescribedQty) - 1));

      // Update prescription_items.dispensed_quantity and repeats_used
      await dbMutate({
        table: 'prescription_items',
        operation: 'UPDATE',
        data: {
          id: iId,
          _local_id: iId,
          dispensed_quantity: newDispensedQty,
          repeats_used: newRepeatsUsed,
        },
      });

      // Create dispensing_event
      const eventId = uuidv4();
      const eventRecord = (await dbMutate({
        table: 'dispensing_events',
        operation: 'INSERT',
        data: {
          id: eventId,
          _local_id: eventId,
          organization_id: organizationId,
          store_id: storeId,
          terminal_id: terminalId,
          prescription_id: canonicalRxId,
          prescription_item_id: iId,
          sale_id: saleId,
          sale_item_id: saleItemId,
          product_id: productId,
          batch_id: batchId,
          quantity_dispensed: quantityDispensed,
          base_unit_quantity: baseUnitQuantity,
          dispensed_by: dispensedBy,
          dispensed_at: new Date().toISOString(),
          created_at: new Date().toISOString(),
        },
      })) as DispensingEvent;

      // Check if ALL items in prescription are fully dispensed
      const rx = (await PrescriptionService.getPrescriptionById(prescriptionId, organizationId))!;
      const pId = rx.id || rx._local_id!;
      let allFullyDispensed = true;

      rx.items?.forEach((it) => {
        const itId = it.id || it._local_id;
        const itQty = itId === iId ? newDispensedQty : Number(it.dispensed_quantity || 0);
        const itAllowed = Number(it.prescribed_quantity || 0) * (1 + Number(it.repeats_authorized || 0));
        if (itQty < itAllowed) {
          allFullyDispensed = false;
        }
      });

      const newRxStatus = allFullyDispensed ? 'DISPENSED' : 'PARTIALLY_DISPENSED';
      await dbMutate({
        table: 'prescriptions',
        operation: 'UPDATE',
        data: {
          id: pId,
          _local_id: pId,
          status: newRxStatus,
        },
        whereScope: { organization_id: organizationId },
      });

      return eventRecord;
    });
  }

  static async getRefillEligibility(prescriptionId: string, prescriptionItemId: string, organizationId?: string): Promise<{
    status: RefillEligibility;
    repeatsAuthorized: number;
    repeatsUsed: number;
    remainingRepeats: number;
    validUntil?: string | null;
  }> {
    const rx = await PrescriptionService.getPrescriptionById(prescriptionId, organizationId);
    if (!rx) {
      return { status: 'NOT_ELIGIBLE', repeatsAuthorized: 0, repeatsUsed: 0, remainingRepeats: 0 };
    }

    if (rx.status === 'EXPIRED' || (rx.valid_until && new Date(rx.valid_until).getTime() < Date.now())) {
      return { status: 'EXPIRED', repeatsAuthorized: 0, repeatsUsed: 0, remainingRepeats: 0, validUntil: rx.valid_until };
    }

    if (rx.status === 'REJECTED' || rx.status === 'CANCELLED') {
      return { status: 'NOT_ELIGIBLE', repeatsAuthorized: 0, repeatsUsed: 0, remainingRepeats: 0 };
    }

    const itemRow = await dbQueryOne<any>(
      'SELECT * FROM prescription_items WHERE (id = ? OR _local_id = ?) AND prescription_id = ? AND _deleted = 0',
      [prescriptionItemId, prescriptionItemId, rx.id || rx._local_id]
    );

    if (!itemRow) {
      return { status: 'NOT_ELIGIBLE', repeatsAuthorized: 0, repeatsUsed: 0, remainingRepeats: 0 };
    }

    const prescribedQty = Math.max(1, Number(itemRow.prescribed_quantity || 1));
    const repeatsAuth = Number(itemRow.repeats_authorized || 0);
    const dispensedQty = Number(itemRow.dispensed_quantity || 0);
    const computedRepeatsUsed = Math.min(repeatsAuth, Math.max(0, Math.ceil(dispensedQty / prescribedQty) - 1));
    const repeatsUsed = Math.max(Number(itemRow.repeats_used || 0), computedRepeatsUsed);
    const totalAllowed = prescribedQty * (1 + repeatsAuth);
    const remainingRepeats = Math.max(0, repeatsAuth - repeatsUsed);

    if (itemRow.repeats_valid_until && new Date(itemRow.repeats_valid_until).getTime() < Date.now() && dispensedQty >= prescribedQty) {
      return {
        status: 'EXPIRED',
        repeatsAuthorized: repeatsAuth,
        repeatsUsed,
        remainingRepeats: 0,
        validUntil: itemRow.repeats_valid_until,
      };
    }

    if (dispensedQty >= totalAllowed) {
      return {
        status: 'EXHAUSTED',
        repeatsAuthorized: repeatsAuth,
        repeatsUsed: Math.max(repeatsUsed, repeatsAuth),
        remainingRepeats: 0,
        validUntil: itemRow.repeats_valid_until,
      };
    }

    const repeatIntervalDays = Number(itemRow.repeat_interval_days || 0);
    if (repeatIntervalDays > 0 && dispensedQty >= prescribedQty) {
      const lastEvent = await dbQueryOne<{ dispensed_at: string }>(
        'SELECT dispensed_at FROM dispensing_events WHERE prescription_item_id = ? AND _deleted = 0 ORDER BY dispensed_at DESC LIMIT 1',
        [itemRow.id || itemRow._local_id]
      );
      if (lastEvent?.dispensed_at) {
        const nextAllowedMs = new Date(lastEvent.dispensed_at).getTime() + repeatIntervalDays * 86400000;
        if (Date.now() < nextAllowedMs) {
          return {
            status: 'ELIGIBLE_FROM_DATE',
            repeatsAuthorized: repeatsAuth,
            repeatsUsed,
            remainingRepeats,
            validUntil: new Date(nextAllowedMs).toISOString(),
          };
        }
      }
    }

    return {
      status: 'ELIGIBLE_NOW',
      repeatsAuthorized: repeatsAuth,
      repeatsUsed,
      remainingRepeats,
      validUntil: itemRow.repeats_valid_until,
    };
  }

  static async getDispensingHistory(prescriptionId: string, organizationId?: string): Promise<DispensingEvent[]> {
    const rows = await dbQuery<DispensingEvent>(
      'SELECT * FROM dispensing_events WHERE prescription_id = ? AND _deleted = 0' + (organizationId ? ' AND organization_id = ?' : '') + ' ORDER BY dispensed_at DESC',
      [prescriptionId, ...(organizationId ? [organizationId] : [])]
    );
    return rows;
  }
}
