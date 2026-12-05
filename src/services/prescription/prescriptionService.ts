import { dbQuery, dbQueryOne, dbMutate, isPostgresActive, withDbTransaction } from '../../lib/repo';
import {
  Prescription,
  PrescriptionItem,
  PrescriptionStatus,
  RejectionReason,
  PrescriptionSource,
} from '../../domain/prescriptionTypes';
import { DoctorService } from './doctorService';
import { v4 as uuidv4 } from 'uuid';
import { AppError } from '../../lib/appError';

export class PrescriptionService {
  static async createPrescription(params: {
    organizationId: string;
    storeId?: string | null;
    patientId?: string | null;
    prescriptionNumber?: string;
    externalRxNumber?: string | null;
    doctorId?: string | null;
    doctorName: string;
    doctorRegistrationNumber: string;
    prescribedAt?: string;
    validFrom?: string;
    validUntil?: string | null;
    documentUrl: string;
    documentHash?: string | null;
    source?: PrescriptionSource;
    notes?: string | null;
    createdBy?: string | null;
    items?: Array<{
      sequence?: number;
      raw_text: string;
      prescribed_name: string;
      matched_product_id?: string | null;
      generic_name?: string | null;
      strength?: string | null;
      dosage_form?: string | null;
      dose_text?: string | null;
      frequency_text?: string | null;
      duration_text?: string | null;
      prescribed_quantity?: number;
      repeats_authorized?: number;
      repeat_interval_days?: number | null;
      repeats_valid_until?: string | null;
      substitution_allowed?: boolean;
      notes?: string | null;
    }>;
  }): Promise<{ prescription: Prescription; isDuplicateHashWarning: boolean }> {
    const {
      organizationId,
      storeId = null,
      patientId = null,
      externalRxNumber = null,
      doctorId = null,
      doctorName,
      doctorRegistrationNumber,
      prescribedAt = new Date().toISOString(),
      validFrom = new Date().toISOString(),
      validUntil = null,
      documentUrl,
      documentHash = null,
      source = 'FILE_UPLOAD',
      notes = null,
      createdBy = null,
      items = [],
    } = params;

    if (validUntil && new Date(validUntil).getTime() < new Date(validFrom).getTime()) {
      throw new AppError(400, 'Prescription valid_until cannot be earlier than valid_from', 'INVALID_RX_VALIDITY');
    }

    return withDbTransaction(async () => {
      if (storeId) {
        const store = await dbQueryOne(
          'SELECT id FROM stores WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0',
          [storeId, storeId, organizationId]
        );
        if (!store) {
          throw new AppError(400, 'Store does not belong to your organization');
        }
      }
      if (patientId) {
        const patient = await dbQueryOne(
          `SELECT id FROM customers WHERE (id = ? OR _local_id = ?) AND _deleted = 0
             AND (organization_id = ? OR (organization_id IS NULL AND clinic_id IN (SELECT id FROM clinics WHERE organization_id = ?)))`,
          [patientId, patientId, organizationId, organizationId]
        );
        if (!patient) {
          throw new AppError(400, 'Patient does not belong to your organization');
        }
      }
      if (doctorId) {
        const doc = await dbQueryOne(
          'SELECT id FROM doctors WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0',
          [doctorId, doctorId, organizationId]
        );
        if (!doc) {
          throw new AppError(400, 'Doctor does not belong to your organization');
        }
      }

      // Check for duplicate document hash
      let isDuplicateHashWarning = false;
      if (documentHash) {
        const existingHash = await dbQueryOne(
          'SELECT id FROM prescriptions WHERE organization_id = ? AND document_hash = ? AND _deleted = 0',
          [organizationId, documentHash]
        );
        if (existingHash) {
          isDuplicateHashWarning = true;
        }
      }

      // Auto-resolve or register Doctor Master record while preserving snapshots
      let resolvedDoctorId: string | null = doctorId || null;
      if (!resolvedDoctorId && doctorRegistrationNumber) {
        const doc = await DoctorService.findOrCreateByRegistration({
          organizationId,
          name: doctorName,
          registrationNumber: doctorRegistrationNumber,
        });
        resolvedDoctorId = doc.id || doc._local_id || null;
      }

      const prescriptionId = uuidv4();
      const rxNumber = params.prescriptionNumber || `RX-${Date.now().toString().slice(-8)}-${prescriptionId.slice(0, 4).toUpperCase()}`;

      const rxRecord = (await dbMutate({
        table: 'prescriptions',
        operation: 'INSERT',
        data: {
          id: prescriptionId,
          _local_id: prescriptionId,
          organization_id: organizationId,
          store_id: storeId,
          patient_id: patientId,
          prescription_number: rxNumber,
          external_rx_number: externalRxNumber,
          doctor_id: resolvedDoctorId || null,
          doctor_name_snapshot: doctorName.trim(),
          doctor_registration_number_snapshot: doctorRegistrationNumber.trim().toUpperCase(),
          prescribed_at: prescribedAt,
          valid_from: validFrom,
          valid_until: validUntil,
          document_url: documentUrl,
          document_hash: documentHash,
          source,
          status: 'NEEDS_REVIEW',
          verification_status: 'UNVERIFIED',
          notes,
          created_by: createdBy,
          created_at: new Date().toISOString(),
        },
      })) as Prescription;

      // Insert Prescription Items
      const insertedItems: PrescriptionItem[] = [];
      for (let index = 0; index < items.length; index++) {
        const item = items[index];
        const itemId = uuidv4();
        const seq = item.sequence || index + 1;
        const matchStatus = item.matched_product_id ? 'AUTO_MATCHED' : 'UNMATCHED';

        const itemRecord = (await dbMutate({
          table: 'prescription_items',
          operation: 'INSERT',
          data: {
            id: itemId,
            _local_id: itemId,
            prescription_id: prescriptionId,
            sequence: seq,
            raw_text: item.raw_text,
            matched_product_id: item.matched_product_id || null,
            generic_name: item.generic_name || null,
            prescribed_name: item.prescribed_name,
            strength: item.strength || null,
            dosage_form: item.dosage_form || null,
            dose_text: item.dose_text || null,
            frequency_text: item.frequency_text || null,
            duration_text: item.duration_text || null,
            prescribed_quantity: item.prescribed_quantity || 1,
            dispensed_quantity: 0,
            repeats_authorized: item.repeats_authorized || 0,
            repeats_used: 0,
            repeat_interval_days: item.repeat_interval_days || null,
            repeats_valid_until: item.repeats_valid_until || null,
            substitution_allowed: item.substitution_allowed !== false ? 1 : 0,
            notes: item.notes || null,
            match_status: matchStatus,
            created_at: new Date().toISOString(),
          },
        })) as PrescriptionItem;

        insertedItems.push(itemRecord);
      }

      rxRecord.items = insertedItems;

      return {
        prescription: rxRecord,
        isDuplicateHashWarning,
      };
    });
  }

  static async getPrescriptionById(id: string, organizationId?: string): Promise<Prescription | null> {
    const rx = await dbQueryOne<any>(
      'SELECT * FROM prescriptions WHERE (id = ? OR _local_id = ?) AND _deleted = 0' + (organizationId ? ' AND organization_id = ?' : ''),
      [id, id, ...(organizationId ? [organizationId] : [])]
    );

    if (!rx) return null;

    const items = await dbQuery<any>(
      'SELECT * FROM prescription_items WHERE prescription_id = ? AND _deleted = 0 ORDER BY sequence ASC',
      [rx.id || rx._local_id]
    );

    rx.items = items;
    return rx as Prescription;
  }

  static async getQueue(params: {
    organizationId: string;
    storeId?: string;
    status?: PrescriptionStatus;
    assignedTo?: string;
    patientId?: string;
    page?: number;
    limit?: number;
  }): Promise<{ prescriptions: Prescription[]; total: number; page: number; totalPages: number }> {
    const page = Math.max(1, Number(params.page || 1));
    const limit = Math.min(100, Math.max(1, Number(params.limit || 20)));
    const { organizationId, storeId, status, assignedTo, patientId } = params;
    const offset = (page - 1) * limit;

    let whereClause = 'WHERE organization_id = ? AND _deleted = 0';
    const sqlParams: any[] = [organizationId];

    if (storeId) {
      whereClause += ' AND (store_id = ? OR store_id IS NULL)';
      sqlParams.push(storeId);
    }

    if (status) {
      whereClause += ' AND status = ?';
      sqlParams.push(status);
    }

    if (assignedTo) {
      whereClause += ' AND assigned_to = ?';
      sqlParams.push(assignedTo);
    }

    if (patientId) {
      whereClause += ' AND patient_id = ?';
      sqlParams.push(patientId);
    }

    const countRow = await dbQueryOne<{ count: number | string }>(
      `SELECT COUNT(*) as count FROM prescriptions ${whereClause}`,
      sqlParams
    );

    const total = Number(countRow?.count || 0);
    const totalPages = Math.ceil(total / limit) || 1;

    const rows = await dbQuery<any>(
      `SELECT * FROM prescriptions ${whereClause} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [...sqlParams, limit, offset]
    );

    if (rows.length > 0) {
      const rxIds = rows.map((r) => r.id || r._local_id).filter(Boolean);
      const allItems = await dbQuery<any>(
        `SELECT * FROM prescription_items WHERE prescription_id IN (${rxIds.map(() => '?').join(',')}) AND _deleted = 0 ORDER BY sequence ASC`,
        rxIds
      );
      const itemsByRx = new Map<string, any[]>();
      for (const item of allItems) {
        const list = itemsByRx.get(item.prescription_id) || [];
        list.push(item);
        itemsByRx.set(item.prescription_id, list);
      }
      rows.forEach((rx) => {
        rx.items = itemsByRx.get(rx.id || rx._local_id) || [];
      });
    }

    return {
      prescriptions: rows as Prescription[],
      total,
      page,
      totalPages,
    };
  }

  static async claimPrescription(params: { prescriptionId: string; pharmacistId: string; organizationId?: string }): Promise<Prescription> {
    return withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const rx = await dbQueryOne<any>(
        'SELECT * FROM prescriptions WHERE (id = ? OR _local_id = ?) AND _deleted = 0' + (params.organizationId ? ' AND organization_id = ?' : '') + lockSuffix,
        [params.prescriptionId, params.prescriptionId, ...(params.organizationId ? [params.organizationId] : [])]
      );
      if (!rx) {
        throw new AppError(404, 'Prescription not found', 'RX_NOT_FOUND');
      }
      if (['VERIFIED', 'REJECTED', 'DISPENSED', 'PARTIALLY_DISPENSED', 'CANCELLED', 'EXPIRED'].includes(rx.status)) {
        throw new AppError(409, `Cannot claim prescription in status '${rx.status}'`, 'INVALID_RX_STATE');
      }

      const pId = rx.id || rx._local_id!;
      await dbMutate({
        table: 'prescriptions',
        operation: 'UPDATE',
        data: {
          id: pId,
          _local_id: pId,
          assigned_to: params.pharmacistId,
          assigned_at: new Date().toISOString(),
          verification_status: 'IN_REVIEW',
        },
        whereScope: { organization_id: rx.organization_id },
      });

      return (await this.getPrescriptionById(pId, rx.organization_id))!;
    });
  }

  static async verifyPrescription(params: {
    prescriptionId: string;
    organizationId?: string;
    verifiedBy: string;
    itemUpdates?: Array<{
      itemId: string;
      matchedProductId?: string | null;
      prescribedQuantity?: number;
      substitutionAllowed?: boolean;
    }>;
    notes?: string;
  }): Promise<Prescription> {
    return withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const rx = await dbQueryOne<any>(
        'SELECT * FROM prescriptions WHERE (id = ? OR _local_id = ?) AND _deleted = 0' + (params.organizationId ? ' AND organization_id = ?' : '') + lockSuffix,
        [params.prescriptionId, params.prescriptionId, ...(params.organizationId ? [params.organizationId] : [])]
      );
      if (!rx) {
        throw new AppError(404, 'Prescription not found', 'RX_NOT_FOUND');
      }

      if (['REJECTED', 'CANCELLED', 'EXPIRED', 'DISPENSED', 'PARTIALLY_DISPENSED'].includes(rx.status)) {
        throw new AppError(409, `Cannot verify prescription in status '${rx.status}'`, 'INVALID_RX_STATE');
      }

      if (rx.valid_until && new Date(rx.valid_until).getTime() < Date.now()) {
        throw new AppError(409, 'Cannot verify an expired prescription', 'RX_EXPIRED');
      }

      const pId = rx.id || rx._local_id!;

      for (const upd of params.itemUpdates || []) {
        const item = await dbQueryOne<{ prescription_id: string }>(
          'SELECT prescription_id FROM prescription_items WHERE (id = ? OR _local_id = ?) AND _deleted = 0',
          [upd.itemId, upd.itemId]
        );
        if (!item || item.prescription_id !== pId) {
          throw new AppError(400, 'Item does not belong to this prescription');
        }
        if (upd.prescribedQuantity !== undefined && (!Number.isInteger(upd.prescribedQuantity) || upd.prescribedQuantity <= 0)) {
          throw new AppError(400, 'Prescribed quantity must be a positive integer');
        }
        if (upd.matchedProductId) {
          const med = await dbQueryOne(
            'SELECT id FROM medicines WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0',
            [upd.matchedProductId, upd.matchedProductId, rx.organization_id]
          );
          if (!med) {
            throw new AppError(400, 'Medicine does not belong to prescription organization');
          }
        }
      }

      // Perform item updates if provided
      if (params.itemUpdates && params.itemUpdates.length > 0) {
        for (const upd of params.itemUpdates) {
          const itemRow = await dbQueryOne<any>(
            'SELECT * FROM prescription_items WHERE (id = ? OR _local_id = ?) AND _deleted = 0',
            [upd.itemId, upd.itemId]
          );

          if (itemRow) {
            const iId = itemRow.id || itemRow._local_id;
            await dbMutate({
              table: 'prescription_items',
              operation: 'UPDATE',
              data: {
                id: iId,
                _local_id: iId,
                matched_product_id: upd.matchedProductId !== undefined ? upd.matchedProductId : itemRow.matched_product_id,
                prescribed_quantity: upd.prescribedQuantity !== undefined ? upd.prescribedQuantity : itemRow.prescribed_quantity,
                substitution_allowed: upd.substitutionAllowed !== undefined ? (upd.substitutionAllowed ? 1 : 0) : itemRow.substitution_allowed,
                match_status: upd.matchedProductId ? 'VERIFIED' : itemRow.match_status,
              },
            });
          }
        }
      }

      const verifiedAt = new Date().toISOString();
      await dbMutate({
        table: 'prescriptions',
        operation: 'UPDATE',
        data: {
          id: pId,
          _local_id: pId,
          status: 'VERIFIED',
          verification_status: 'VERIFIED',
          verified_by: params.verifiedBy,
          verified_at: verifiedAt,
          notes: params.notes || rx.notes,
        },
        whereScope: { organization_id: rx.organization_id },
      });

      return (await this.getPrescriptionById(pId, rx.organization_id))!;
    });
  }

  static async rejectPrescription(params: {
    prescriptionId: string;
    organizationId?: string;
    rejectedBy: string;
    rejectionReason: RejectionReason | string;
    notes?: string;
  }): Promise<Prescription> {
    return withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const rx = await dbQueryOne<any>(
        'SELECT * FROM prescriptions WHERE (id = ? OR _local_id = ?) AND _deleted = 0' + (params.organizationId ? ' AND organization_id = ?' : '') + lockSuffix,
        [params.prescriptionId, params.prescriptionId, ...(params.organizationId ? [params.organizationId] : [])]
      );
      if (!rx) {
        throw new AppError(404, 'Prescription not found', 'RX_NOT_FOUND');
      }
      if (['DISPENSED', 'PARTIALLY_DISPENSED', 'CANCELLED'].includes(rx.status)) {
        throw new AppError(409, `Cannot reject prescription in status '${rx.status}'`, 'INVALID_RX_STATE');
      }

      const pId = rx.id || rx._local_id!;
      await dbMutate({
        table: 'prescriptions',
        operation: 'UPDATE',
        data: {
          id: pId,
          _local_id: pId,
          status: 'REJECTED',
          verification_status: 'REJECTED',
          verified_by: params.rejectedBy,
          verified_at: new Date().toISOString(),
          rejection_reason: params.rejectionReason,
          notes: params.notes || rx.notes,
        },
        whereScope: { organization_id: rx.organization_id },
      });

      return (await this.getPrescriptionById(pId, rx.organization_id))!;
    });
  }
}
