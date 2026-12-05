// shortbookV2Service.ts — Shortbook V2 Multi-Source Request Consolidation Service
import { v4 as uuidv4 } from 'uuid';
import { AppError } from '../../lib/appError';
import { dbMutate, dbQuery } from '../../lib/repo';
import { ShortbookConsolidatedItem } from '../../domain/inventoryTypes';

export class ShortbookV2Service {
  static async recordShortageRequest(params: {
    clinicId?: string | null;
    medicineId: string;
    quantityNeeded?: number;
    reason?: string;
    source?: 'LOW_STOCK' | 'STOCKOUT' | 'CUSTOMER_REQUEST' | 'PRESCRIPTION_UNAVAILABLE' | 'MANUAL';
    preferredSupplierId?: string | null;
  }): Promise<any> {
    const {
      clinicId,
      medicineId,
      quantityNeeded = 1,
      reason = 'Out of Stock',
      source = 'CUSTOMER_REQUEST',
      preferredSupplierId = null,
    } = params;

    if (!clinicId) {
      throw new AppError(400, 'clinicId is required to record shortage request', 'CLINIC_REQUIRED');
    }

    const id = uuidv4();
    const now = new Date().toISOString();

    await dbMutate({
      table: 'shortbook',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        clinic_id: clinicId,
        medicine_id: medicineId,
        reason: `[${source}] ${reason}`,
        quantity_needed: quantityNeeded,
        preferred_supplier_id: preferredSupplierId,
        is_ordered: 0,
        created_at: now,
      },
    });

    return { id, medicineId, quantityNeeded, source, recordedAt: now };
  }

  static async getConsolidatedShortbook(clinicId?: string | null): Promise<ShortbookConsolidatedItem[]> {
    if (!clinicId) {
      throw new AppError(400, 'clinicId is required to view shortbook', 'CLINIC_REQUIRED');
    }
    const query = `
      SELECT sb.*, m.name AS medicine_name, m.generic_name, s.name AS supplier_name
      FROM shortbook sb
      JOIN medicines m ON m.id = sb.medicine_id
      LEFT JOIN suppliers s ON s.id = sb.preferred_supplier_id
      WHERE sb.is_ordered = 0 AND sb._deleted = 0 AND sb.clinic_id = ?
      ORDER BY sb.created_at DESC
    `;
    const rows = await dbQuery<any>(query, [clinicId]);
    const consolidatedMap = new Map<string, ShortbookConsolidatedItem>();

    for (const r of rows) {
      const existing = consolidatedMap.get(r.medicine_id);
      const isCustomerReq = String(r.reason || '').includes('CUSTOMER_REQUEST');
      const isRxShortage = String(r.reason || '').includes('PRESCRIPTION_UNAVAILABLE');
      const sourceTag = String(r.reason || '').startsWith('[')
        ? String(r.reason).split(']')[0].replace('[', '')
        : 'MANUAL';

      if (!existing) {
        consolidatedMap.set(r.medicine_id, {
          medicineId: r.medicine_id,
          medicineName: r.medicine_name,
          genericName: r.generic_name,
          totalQuantityNeeded: Number(r.quantity_needed || 1),
          requestCount: 1,
          customerRequestCount: isCustomerReq ? 1 : 0,
          prescriptionShortageCount: isRxShortage ? 1 : 0,
          firstRequestedAt: r.created_at,
          lastRequestedAt: r.created_at,
          sources: [sourceTag],
          preferredSupplierId: r.preferred_supplier_id,
          preferredSupplierName: r.supplier_name,
        });
      } else {
        existing.totalQuantityNeeded += Number(r.quantity_needed || 1);
        existing.requestCount += 1;
        if (isCustomerReq) existing.customerRequestCount += 1;
        if (isRxShortage) existing.prescriptionShortageCount += 1;
        if (!existing.sources.includes(sourceTag)) existing.sources.push(sourceTag);
        if (new Date(r.created_at) < new Date(existing.firstRequestedAt)) {
          existing.firstRequestedAt = r.created_at;
        }
        if (new Date(r.created_at) > new Date(existing.lastRequestedAt)) {
          existing.lastRequestedAt = r.created_at;
        }
      }
    }

    return Array.from(consolidatedMap.values());
  }
}
