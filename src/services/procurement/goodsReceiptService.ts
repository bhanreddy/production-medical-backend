// goodsReceiptService.ts — Enterprise Goods Receipt Note (GRN), Batch Inward & Multi-State Stock Engine
import { dbMutate, dbQuery, dbQueryOne, isPostgresActive, withDbTransaction } from '../../lib/repo';
import { Money } from '../../lib/money';
import { v4 as uuidv4 } from 'uuid';
import {
  GoodsReceipt,
  GoodsReceiptItem,
  GoodsReceiptStatus,
} from '../../domain/procurementTypes';
import { DocumentNumberingService } from '../documentNumbering';
import { ProcurementPolicyService } from './procurementPolicyService';
import { InventoryPositionService } from '../inventoryPosition';
import { AppError } from '../../lib/appError';

export interface CreateGoodsReceiptParams {
  organizationId: string;
  storeId?: string | null;
  warehouseId?: string | null;
  supplierId: string;
  poId?: string | null;
  supplierDeliveryNote?: string | null;
  receivedBy: string;
  notes?: string | null;
  items: Array<{
    poItemId?: string | null;
    medicineId: string;
    batchNumber: string;
    manufacturingDate?: string | null;
    expiryDate: string;
    orderedQuantity?: number;
    receivedPaidQuantity: number;
    freeQuantity?: number;
    rejectedQuantity?: number;
    damagedQuantity?: number;
    shortQuantity?: number;
    excessQuantity?: number;
    purchaseRatePaise: number;
    mrpPaise?: number;
    gstRate?: number;
    discountPct?: number;
    rejectionReason?: string | null;
    damageNotes?: string | null;
  }>;
}

export class GoodsReceiptService {
  /**
   * Create a new Goods Receipt Note (GRN) draft
   */
  static async createGoodsReceipt(params: CreateGoodsReceiptParams): Promise<GoodsReceipt> {
    const {
      organizationId,
      storeId = null,
      warehouseId = null,
      supplierId,
      poId = null,
      supplierDeliveryNote = null,
      receivedBy,
      notes = null,
      items,
    } = params;

    if (!items || items.length === 0) {
      throw new AppError(400, 'GRN must contain at least one item');
    }

    return withDbTransaction(async () => {
      const supplierRow = await dbQueryOne(
        'SELECT id FROM suppliers WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0 LIMIT 1',
        [supplierId, supplierId, organizationId]
      );
      if (!supplierRow) {
        throw new AppError(404, 'Supplier not found in organization', 'SUPPLIER_NOT_FOUND');
      }

      for (const it of items) {
        const paidQty = Number(it.receivedPaidQuantity || 0);
        const freeQty = Number(it.freeQuantity || 0);
        const rejQty = Number(it.rejectedQuantity || 0);
        const dmgQty = Number(it.damagedQuantity || 0);
        if (paidQty < 0 || freeQty < 0 || rejQty < 0 || dmgQty < 0) {
          throw new AppError(400, 'GRN item quantities cannot be negative');
        }
        if (rejQty + dmgQty > paidQty + freeQty) {
          throw new AppError(400, `Rejected (${rejQty}) + Damaged (${dmgQty}) exceeds total received (${paidQty + freeQty}) for medicine ${it.medicineId}`);
        }
        const medRow = await dbQueryOne(
          `SELECT id FROM medicines
           WHERE (id = ? OR _local_id = ?) AND _deleted = 0
             AND (organization_id = ? OR (organization_id IS NULL AND clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0)))
           LIMIT 1`,
          [it.medicineId, it.medicineId, organizationId, organizationId]
        );
        if (!medRow) {
          throw new AppError(404, `Medicine ${it.medicineId} not found in organization`);
        }
      }

      const policy = await ProcurementPolicyService.getPolicy(organizationId);
      const grnId = uuidv4();
      const grnNumber = await DocumentNumberingService.generate({
        organizationId,
        storeId,
        documentType: 'GRN',
      });

      const nowIso = new Date().toISOString();
      let initialStatus: GoodsReceiptStatus = 'RECEIVING';

      // Validate shelf-life against policy
      const today = new Date();
      for (const it of items) {
        const expDate = new Date(it.expiryDate);
        const diffDays = Math.ceil((expDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
        if (diffDays < policy.minShelfLifeDaysReceipt) {
          initialStatus = 'REVIEW'; // Requires review for near-expiry receipt
        }
      }

      for (const it of items) {
        const orderedQty = it.orderedQuantity || 0;
        const paidQty = it.receivedPaidQuantity;
        if (orderedQty > 0 && paidQty > orderedQty) {
          const excessQty = paidQty - orderedQty;
          const excessPct = (excessQty / orderedQty) * 100;
          if (excessPct > policy.allowExcessReceiptTolerancePct) {
            initialStatus = 'REVIEW';
          }
        }
      }

      await dbMutate({
        table: 'goods_receipts',
        operation: 'INSERT',
        data: {
          id: grnId,
          _local_id: grnId,
          organization_id: organizationId,
          store_id: storeId,
          warehouse_id: warehouseId,
          supplier_id: supplierId,
          po_id: poId,
          grn_number: grnNumber,
          supplier_delivery_note: supplierDeliveryNote,
          received_at: nowIso,
          received_by: receivedBy,
          status: initialStatus,
          notes,
        },
      });

      for (const it of items) {
        const itemId = uuidv4();
        const paidQty = it.receivedPaidQuantity;
        const freeQty = it.freeQuantity || 0;
        const rejQty = it.rejectedQuantity || 0;
        const dmgQty = it.damagedQuantity || 0;
        const orderedQty = it.orderedQuantity || 0;

        // Net accepted sound units = (Paid + Free) - Rejected - Damaged
        const totalPhysical = paidQty + freeQty;
        const acceptedQty = Math.max(0, totalPhysical - rejQty - dmgQty);

        // Evaluate excess / short
        let shortQty = it.shortQuantity || 0;
        let excessQty = it.excessQuantity || 0;
        if (orderedQty > 0) {
          if (paidQty < orderedQty) {
            shortQty = orderedQty - paidQty;
          } else if (paidQty > orderedQty) {
            excessQty = paidQty - orderedQty;
          }
        }

        // Calculate effective unit acquisition cost
        const grossPaise = it.purchaseRatePaise * paidQty;
        const discAmtPaise = Math.round((grossPaise * (it.discountPct || 0)) / 100);
        const netPaidPaise = grossPaise - discAmtPaise;
        const effectiveCostPaise = acceptedQty > 0 ? Math.round(netPaidPaise / acceptedQty) : it.purchaseRatePaise;

        let schemeSummary = null;
        if (freeQty > 0) {
          schemeSummary = `Received ${freeQty} free units with ${paidQty} paid`;
        }

        await dbMutate({
          table: 'goods_receipt_items',
          operation: 'INSERT',
          data: {
            id: itemId,
            _local_id: itemId,
            grn_id: grnId,
            po_item_id: it.poItemId || null,
            organization_id: organizationId,
            medicine_id: it.medicineId,
            batch_number: it.batchNumber,
            manufacturing_date: it.manufacturingDate || null,
            expiry_date: it.expiryDate,
            ordered_quantity: orderedQty,
            received_paid_quantity: paidQty,
            free_quantity: freeQty,
            rejected_quantity: rejQty,
            damaged_quantity: dmgQty,
            short_quantity: shortQty,
            excess_quantity: excessQty,
            accepted_quantity: acceptedQty,
            purchase_rate_paise: it.purchaseRatePaise,
            mrp_paise: it.mrpPaise || 0,
            gst_rate: it.gstRate !== undefined ? it.gstRate : 12.0,
            discount_pct: it.discountPct || 0.0,
            scheme_summary: schemeSummary,
            effective_cost_paise: effectiveCostPaise,
            rejection_reason: it.rejectionReason || null,
            damage_notes: it.damageNotes || null,
          },
        });
      }

      return (await this.getGrnById(grnId, organizationId))!;
    });
  }

  /**
   * Post Goods Receipt Note (GRN)
   */
  static async postGoodsReceipt(params: {
    grnId: string;
    organizationId: string;
    postedBy: string;
    approveReview?: boolean;
    userRole?: string;
  }): Promise<GoodsReceipt> {
    const { grnId, organizationId, postedBy, approveReview = false, userRole } = params;

    return withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const lockedGrn = await dbQueryOne<any>(
        `SELECT * FROM goods_receipts WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0${lockSuffix}`,
        [grnId, grnId, organizationId]
      );
      if (!lockedGrn) throw new AppError(404, 'Goods Receipt Note not found');

      if (lockedGrn.status === 'POSTED') {
        return (await this.getGrnById(grnId, organizationId))!;
      }

      if (lockedGrn.status === 'CANCELLED') {
        throw new AppError(409, 'Cannot post a cancelled GRN');
      }

      if (lockedGrn.status === 'REVIEW') {
        if (!approveReview) {
          throw new AppError(
            409,
            'GRN is flagged for REVIEW (short shelf-life or excess tolerance). Manager review approval is required to post.',
            'GRN_REVIEW_REQUIRED'
          );
        }
        const managerRoles = new Set(['STORE_MANAGER', 'REGIONAL_MANAGER', 'HQ_PROCUREMENT', 'ADMIN', 'OWNER', 'SUPER_ADMIN']);
        if (userRole && !managerRoles.has(userRole.toUpperCase())) {
          throw new AppError(403, 'Unauthorized: Reviewing flagged GRN requires Store Manager or above');
        }
      }

      const grn = (await this.getGrnById(grnId, organizationId))!;
      const policy = await ProcurementPolicyService.getPolicy(organizationId);

      // Concurrency & PO Tolerance Lock
      if (grn.po_id) {
        const po = await dbQueryOne<any>(
          `SELECT * FROM purchase_orders WHERE (id = ? OR _local_id = ?) AND organization_id = ?${lockSuffix}`,
          [grn.po_id, grn.po_id, organizationId]
        );
        if (po) {
          for (const item of grn.items || []) {
            if (item.po_item_id) {
              const poItem = await dbQueryOne<any>(
                `SELECT * FROM purchase_order_items WHERE (id = ? OR _local_id = ?) AND po_id = ?${lockSuffix}`,
                [item.po_item_id, item.po_item_id, po.id]
              );
              if (poItem) {
                const currentReceived = Number(poItem.received_quantity || 0);
                const ordered = Number(poItem.ordered_quantity || 0);
                const maxAllowed = ordered * (1 + policy.allowExcessReceiptTolerancePct / 100);

                if (currentReceived + item.received_paid_quantity > maxAllowed && !(grn.status === 'REVIEW' && approveReview)) {
                  throw new AppError(409, `Receipt exceeds remaining PO quantity and tolerance for item: ${item.medicine_id}`);
                }
              }
            }
          }
        }
      }

      const locationType = grn.warehouse_id ? 'WAREHOUSE' : 'STORE';
      const storeId = grn.store_id || null;
      const warehouseId = grn.warehouse_id || null;

      let resolvedClinicId: string | null = null;
      if (storeId) {
        const storeRow = await dbQueryOne<{ clinic_id: string | null }>(
          'SELECT clinic_id FROM stores WHERE (id = ? OR _local_id = ?) AND organization_id = ? LIMIT 1',
          [storeId, storeId, organizationId]
        );
        resolvedClinicId = storeRow?.clinic_id || null;
      }
      if (!resolvedClinicId) {
        const clinicRow = await dbQueryOne<{ id: string }>(
          'SELECT id FROM clinics WHERE organization_id = ? AND _deleted = 0 ORDER BY created_at ASC LIMIT 1',
          [organizationId]
        );
        resolvedClinicId = clinicRow?.id || null;
      }

      // Process each line item for batch creation, stock positions, and ledger entries
      for (const item of grn.items || []) {
        const acceptedUnits = Number(item.accepted_quantity || 0);
        const damagedUnits = Number(item.damaged_quantity || 0);
        const totalPhysicalOnHand = acceptedUnits + damagedUnits;
        const unitCostRs = Money.toRupees(item.effective_cost_paise);
        const mrpRs = Money.toRupees(item.mrp_paise);

        if (totalPhysicalOnHand <= 0) {
          continue; // Purely rejected units are NOT inventoried
        }

        // 1. Batch Creation / Update with Weighted Blended Purchase Price (sellable quantity_remaining = acceptedUnits)
        const existingBatch = await dbQueryOne<any>(
          `SELECT * FROM medicine_batches
           WHERE medicine_id = ?
             AND batch_number = ?
             AND organization_id = ?
             ${storeId ? 'AND store_id = ?' : 'AND store_id IS NULL'}
           LIMIT 1${lockSuffix}`,
          storeId ? [item.medicine_id, item.batch_number, organizationId, storeId] : [item.medicine_id, item.batch_number, organizationId]
        );

        let batchId: string;
        let newBatchQty: number;

        if (existingBatch) {
          batchId = existingBatch.id || existingBatch._local_id;
          const oldQty = Number(existingBatch.quantity_remaining || 0);
          const oldPp = Number(existingBatch.purchase_price || 0);
          newBatchQty = oldQty + acceptedUnits;

          const blendedPriceRs = Money.calculateBlendedPurchasePrice({
            existingQuantity: oldQty,
            existingPurchasePrice: oldPp,
            newQuantity: acceptedUnits,
            newPurchasePrice: unitCostRs,
          });

          await dbMutate({
            table: 'medicine_batches',
            operation: 'UPDATE',
            data: {
              _local_id: existingBatch._local_id || existingBatch.id,
              quantity_remaining: newBatchQty,
              purchase_price: blendedPriceRs,
              cost_price_paise: Money.toPaise(blendedPriceRs),
              expiry_date: item.expiry_date || existingBatch.expiry_date,
              mrp: mrpRs > 0 ? mrpRs : existingBatch.mrp,
              organization_id: organizationId,
              store_id: storeId,
            },
            whereScope: { organization_id: organizationId },
          });
        } else {
          batchId = uuidv4();
          newBatchQty = acceptedUnits;

          await dbMutate({
            table: 'medicine_batches',
            operation: 'INSERT',
            data: {
              id: batchId,
              _local_id: batchId,
              organization_id: organizationId,
              store_id: storeId,
              ...(resolvedClinicId ? { clinic_id: resolvedClinicId } : {}),
              medicine_id: item.medicine_id,
              supplier_id: grn.supplier_id,
              batch_number: item.batch_number,
              expiry_date: item.expiry_date,
              quantity_in: acceptedUnits,
              quantity_remaining: acceptedUnits,
              purchase_price: unitCostRs,
              cost_price_paise: item.effective_cost_paise,
              mrp: mrpRs,
            },
          });
        }

        // 2. Adjust Multi-State Inventory Position (on_hand = accepted + damaged, damaged = damaged, available = accepted)
        await InventoryPositionService.adjustStock({
          organizationId,
          medicineId: item.medicine_id,
          batchId,
          locationType,
          storeId,
          warehouseId,
          quantityDelta: totalPhysicalOnHand,
        });

        if (damagedUnits > 0) {
          await InventoryPositionService.updateStateQuantities({
            organizationId,
            medicineId: item.medicine_id,
            batchId,
            locationType,
            storeId,
            warehouseId,
            damagedDelta: damagedUnits,
          });
        }

        // 3. Append Immutable Stock Ledger Entry
        const ledgerId = uuidv4();
        await dbMutate({
          table: 'stock_ledger',
          operation: 'INSERT',
          data: {
            id: ledgerId,
            _local_id: ledgerId,
            organization_id: organizationId,
            store_id: storeId,
            warehouse_id: warehouseId,
            ...(resolvedClinicId ? { clinic_id: resolvedClinicId } : {}),
            medicine_id: item.medicine_id,
            batch_id: batchId,
            movement_type: 'PURCHASE_RECEIPT',
            quantity_delta: acceptedUnits,
            balance_after: newBatchQty,
            reference_id: grn.id,
            notes: `GRN ${grn.grn_number} receipt (${item.received_paid_quantity} paid + ${item.free_quantity || 0} free${damagedUnits > 0 ? `, ${damagedUnits} damaged` : ''})`,
            performed_by: postedBy,
          },
        });

        // 4. Update PO Item Received Quantity
        if (item.po_item_id) {
          const poItem = await dbQueryOne<any>(
            'SELECT * FROM purchase_order_items WHERE (id = ? OR _local_id = ?) AND organization_id = ?',
            [item.po_item_id, item.po_item_id, organizationId]
          );
          if (poItem) {
            const updatedReceived = Number(poItem.received_quantity || 0) + item.received_paid_quantity;
            await dbMutate({
              table: 'purchase_order_items',
              operation: 'UPDATE',
              data: {
                _local_id: poItem._local_id || poItem.id,
                received_quantity: updatedReceived,
              },
              whereScope: { organization_id: organizationId },
            });
          }
        }
      }

      // 5. Update PO Status Lifecycle (PARTIALLY_RECEIVED vs RECEIVED)
      if (grn.po_id) {
        const allPoItems = await dbQuery<{ ordered_quantity: number; received_quantity: number }>(
          'SELECT ordered_quantity, received_quantity FROM purchase_order_items WHERE po_id = ? AND organization_id = ? AND _deleted = 0',
          [grn.po_id, organizationId]
        );
        const allLinesFulfilled =
          allPoItems.length > 0 &&
          allPoItems.every((it) => Number(it.received_quantity || 0) >= Number(it.ordered_quantity || 0));

        const newPoStatus = allLinesFulfilled ? 'RECEIVED' : 'PARTIALLY_RECEIVED';
        await dbMutate({
          table: 'purchase_orders',
          operation: 'UPDATE',
          data: {
            _local_id: grn.po_id,
            status: newPoStatus,
          },
          whereScope: { organization_id: organizationId },
        });
      }

      // 6. Mark GRN as POSTED
      await dbMutate({
        table: 'goods_receipts',
        operation: 'UPDATE',
        data: {
          _local_id: grn._local_id || grn.id,
          status: 'POSTED',
        },
        whereScope: { organization_id: organizationId },
      });

      return (await this.getGrnById(grnId, organizationId))!;
    });
  }

  /**
   * Fetch GRN with items and medicine metadata
   */
  static async getGrnById(id: string, organizationId: string): Promise<GoodsReceipt | null> {
    const row = await dbQueryOne<any>(
      `SELECT grn.*, s.name as supplier_name, po.po_number
       FROM goods_receipts grn
       LEFT JOIN suppliers s ON s.id = grn.supplier_id OR s._local_id = grn.supplier_id
       LEFT JOIN purchase_orders po ON po.id = grn.po_id OR po._local_id = grn.po_id
       WHERE (grn.id = ? OR grn._local_id = ?) AND grn.organization_id = ? AND grn._deleted = 0`,
      [id, id, organizationId]
    );

    if (!row) return null;

    const items = await dbQuery<any>(
      `SELECT gri.*, m.name as medicine_name
       FROM goods_receipt_items gri
       LEFT JOIN medicines m ON m.id = gri.medicine_id OR m._local_id = gri.medicine_id
       WHERE (gri.grn_id = ? OR gri.grn_id = ?) AND gri._deleted = 0`,
      [row.id, row._local_id || row.id]
    );

    return {
      ...row,
      items,
    } as GoodsReceipt;
  }

  /**
   * List Goods Receipts with filters
   */
  static async listGoodsReceipts(params: {
    organizationId: string;
    storeId?: string | null;
    supplierId?: string | null;
    poId?: string | null;
    status?: GoodsReceiptStatus;
    limit?: number;
    offset?: number;
  }): Promise<{ data: GoodsReceipt[]; total: number }> {
    const { organizationId, storeId, supplierId, poId, status } = params;
    const limit = Math.min(100, Math.max(1, Number(params.limit || 50)));
    const offset = Math.max(0, Number(params.offset || 0));

    let query = `
      SELECT grn.*, s.name as supplier_name, po.po_number
      FROM goods_receipts grn
      LEFT JOIN suppliers s ON s.id = grn.supplier_id OR s._local_id = grn.supplier_id
      LEFT JOIN purchase_orders po ON po.id = grn.po_id OR po._local_id = grn.po_id
      WHERE grn.organization_id = ? AND grn._deleted = 0
    `;
    const values: any[] = [organizationId];

    if (storeId) {
      query += ` AND grn.store_id = ?`;
      values.push(storeId);
    }
    if (supplierId) {
      query += ` AND grn.supplier_id = ?`;
      values.push(supplierId);
    }
    if (poId) {
      query += ` AND grn.po_id = ?`;
      values.push(poId);
    }
    if (status) {
      query += ` AND grn.status = ?`;
      values.push(status);
    }

    const countRow = await dbQueryOne<{ total: number | string }>(`SELECT COUNT(*) as total FROM (${query}) AS subq`, values);
    const total = Number(countRow?.total || 0);

    query += ` ORDER BY grn.received_at DESC, grn.created_at DESC LIMIT ? OFFSET ?`;
    values.push(limit, offset);

    const rows = await dbQuery<any>(query, values);
    const data = await Promise.all(rows.map(r => this.getGrnById(r.id, organizationId)));

    return { data: data.filter(Boolean) as GoodsReceipt[], total };
  }
}
