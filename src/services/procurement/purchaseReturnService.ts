// purchaseReturnService.ts — Enterprise Purchase Return & Statutory Debit Note Engine
import { dbExecute, dbMutate, dbQuery, dbQueryOne, isPostgresActive, withDbTransaction } from '../../lib/repo';
import { Money } from '../../lib/money';
import { v4 as uuidv4 } from 'uuid';
import {
  PurchaseReturnV2,
  PurchaseReturnLineItem,
  DebitNote,
  PurchaseReturnReason,
} from '../../domain/procurementTypes';
import { DocumentNumberingService } from '../documentNumbering';
import { InventoryPositionService } from '../inventoryPosition';
import { WarehouseOperationsService } from '../warehouse/warehouseOperationsService';
import { SupplierPayableService } from './supplierPayableService';
import { AppError } from '../../lib/appError';

export interface CreatePurchaseReturnParams {
  organizationId: string;
  storeId?: string | null;
  warehouseId?: string | null;
  supplierId: string;
  grnId?: string | null;
  invoiceId?: string | null;
  reason: PurchaseReturnReason;
  notes?: string | null;
  createdBy: string;
  lines: Array<{
    medicineId: string;
    batchId: string;
    binId?: string | null;
    quantity: number;
    ratePaise?: number;
    gstRate?: number;
    notes?: string | null;
  }>;
}

export class PurchaseReturnService {
  /**
   * Create and execute a Purchase Return with Debit Note generation and ledger settlement
   */
  static async createPurchaseReturn(params: CreatePurchaseReturnParams): Promise<PurchaseReturnV2> {
    const {
      organizationId,
      storeId = null,
      warehouseId = null,
      supplierId,
      grnId = null,
      invoiceId = null,
      reason,
      createdBy,
      lines,
    } = params;

    if (!lines || lines.length === 0) {
      throw new AppError(400, 'Purchase return requires at least one line item');
    }

    return withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const supplierRow = await dbQueryOne<any>(
        `SELECT id, _local_id FROM suppliers WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0${lockSuffix}`,
        [supplierId, supplierId, organizationId]
      );
      if (!supplierRow) {
        throw new AppError(404, 'Supplier not found in organization', 'SUPPLIER_NOT_FOUND');
      }
      const resolvedSupplierId = supplierRow.id || supplierId;

      if (grnId) {
        const grnRow = await dbQueryOne<any>(
          `SELECT id, supplier_id FROM goods_receipts WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0`,
          [grnId, grnId, organizationId]
        );
        if (!grnRow) {
          throw new AppError(404, 'Referenced GRN not found in organization');
        }
        if (grnRow.supplier_id !== resolvedSupplierId && grnRow.supplier_id !== supplierId) {
          throw new AppError(400, 'Referenced GRN belongs to a different supplier');
        }
      }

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

      const returnId = uuidv4();
      const returnNumber = await DocumentNumberingService.generate({
        organizationId,
        storeId,
        documentType: 'PURCHASE_RETURN',
      });

      const debitNoteId = uuidv4();
      const debitNoteNumber = await DocumentNumberingService.generate({
        organizationId,
        storeId,
        documentType: 'DEBIT_NOTE',
      });

      const nowIso = new Date().toISOString();
      const locationType = warehouseId ? 'WAREHOUSE' : 'STORE';

      let totalValuePaise = 0;
      let totalGstPaise = 0;
      const processedLines: PurchaseReturnLineItem[] = [];
      const pendingLines: Array<{
        lineId: string;
        batch: any;
        quantity: number;
        ratePaise: number;
        gstRate: number;
        lineTotalPaise: number;
        newBatchRemaining: number;
        notes?: string | null;
      }> = [];

      // Validate stock & deduct under lock
      for (const ln of lines) {
        if (!Number.isFinite(ln.quantity) || ln.quantity <= 0) {
          throw new AppError(400, 'Purchase return quantity must be positive');
        }
        const batch = await dbQueryOne<any>(
          `SELECT mb.*, m.name as medicine_name
           FROM medicine_batches mb
           JOIN medicines m ON m.id = mb.medicine_id OR m._local_id = mb.medicine_id
           WHERE (mb.id = ? OR mb._local_id = ?) AND mb.organization_id = ? AND mb._deleted = 0${lockSuffix}`,
          [ln.batchId, ln.batchId, organizationId]
        );

        if (!batch) {
          throw new AppError(404, `Batch ID ${ln.batchId} not found in inventory`);
        }
        if (batch.supplier_id && batch.supplier_id !== supplierId && batch.supplier_id !== resolvedSupplierId) {
          throw new AppError(400, `Batch ${batch.batch_number} belongs to a different supplier`);
        }

        const onHand = Number(batch.quantity_remaining || 0);
        if (onHand < ln.quantity) {
          throw new AppError(409, `Insufficient stock for batch ${batch.batch_number} (Available: ${onHand}, Requested Return: ${ln.quantity})`);
        }

        const ratePaise = ln.ratePaise !== undefined ? ln.ratePaise : (batch.cost_price_paise || Money.toPaise(Number(batch.purchase_price || 0)));
        const gstRate = ln.gstRate !== undefined ? ln.gstRate : 12.0;

        const lineGrossPaise = ratePaise * ln.quantity;
        const lineGstPaise = Math.round((lineGrossPaise * gstRate) / 100);
        const lineTotalPaise = lineGrossPaise + lineGstPaise;

        totalValuePaise += lineGrossPaise;
        totalGstPaise += lineGstPaise;

        const newBatchRemaining = onHand - ln.quantity;

        // 1. Reduce Batch Stock atomically
        const upd = await dbExecute(
          `UPDATE medicine_batches SET quantity_remaining = quantity_remaining - ? WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND quantity_remaining >= ?`,
          [ln.quantity, batch.id || ln.batchId, batch._local_id || ln.batchId, organizationId, ln.quantity]
        );
        if (!upd.changes) {
          throw new AppError(409, `Concurrent stock conflict returning batch ${batch.batch_number}`);
        }

        // 2. Adjust Multi-State Inventory Position if present
        const posBatchId = batch.id || batch._local_id;
        const posParams: unknown[] = [organizationId, batch.medicine_id, locationType];
        let posWhere = `organization_id = ? AND medicine_id = ? AND location_type = ?`;
        if (posBatchId) {
          posWhere += ' AND batch_id = ?';
          posParams.push(posBatchId);
        } else {
          posWhere += ' AND batch_id IS NULL';
        }
        if (storeId) {
          posWhere += ' AND store_id = ?';
          posParams.push(storeId);
        } else {
          posWhere += ' AND store_id IS NULL';
        }
        if (warehouseId) {
          posWhere += ' AND warehouse_id = ?';
          posParams.push(warehouseId);
        } else {
          posWhere += ' AND warehouse_id IS NULL';
        }
        const posExists = await dbQueryOne(`SELECT id FROM inventory_positions WHERE ${posWhere}`, posParams);
        if (posExists) {
          await InventoryPositionService.adjustStock({
            organizationId,
            medicineId: batch.medicine_id,
            batchId: batch.id || batch._local_id,
            locationType,
            storeId,
            warehouseId,
            quantityDelta: -ln.quantity,
          });
        }

        if (warehouseId) {
          const targetBatchId = batch.id || batch._local_id;
          if (ln.binId) {
            await WarehouseOperationsService.adjustBinStock({
              organizationId,
              warehouseId,
              binId: ln.binId,
              medicineId: batch.medicine_id,
              batchId: targetBatchId,
              quantityDelta: -ln.quantity,
            });
          } else {
            const binRows = await dbQuery<any>(
              `SELECT bin_id, quantity FROM inventory_bin_positions
               WHERE organization_id = ? AND warehouse_id = ? AND batch_id = ? AND quantity > 0 AND _deleted = 0
               ORDER BY quantity DESC`,
              [organizationId, warehouseId, targetBatchId]
            );
            let remToDeduct = ln.quantity;
            for (const br of binRows) {
              if (remToDeduct <= 0) break;
              const take = Math.min(remToDeduct, Number(br.quantity || 0));
              if (take > 0) {
                await WarehouseOperationsService.adjustBinStock({
                  organizationId,
                  warehouseId,
                  binId: br.bin_id,
                  medicineId: batch.medicine_id,
                  batchId: targetBatchId,
                  quantityDelta: -take,
                });
                remToDeduct -= take;
              }
            }
          }
        }

        // 3. Append Immutable Stock Ledger Movement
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
            medicine_id: batch.medicine_id,
            batch_id: batch.id,
            movement_type: 'PURCHASE_RETURN',
            quantity_delta: -ln.quantity,
            balance_after: newBatchRemaining,
            reference_id: returnId,
            notes: `Purchase Return ${returnNumber} (${reason}): Returned ${ln.quantity} units to supplier`,
            performed_by: createdBy,
          },
        });

        pendingLines.push({
          lineId: uuidv4(),
          batch,
          quantity: ln.quantity,
          ratePaise,
          gstRate,
          lineTotalPaise,
          newBatchRemaining,
          notes: ln.notes,
        });
      }

      const netGrandTotalPaise = totalValuePaise + totalGstPaise;

      // 4. Create Purchase Return Header FIRST (FK safe for PG)
      const returnHeader = await dbMutate({
        table: 'purchase_returns',
        operation: 'INSERT',
        data: {
          id: returnId,
          _local_id: returnId,
          organization_id: organizationId,
          ...(resolvedClinicId ? { clinic_id: resolvedClinicId } : {}),
          store_id: storeId,
          warehouse_id: warehouseId,
          supplier_id: resolvedSupplierId,
          return_number: returnNumber,
          grn_id: grnId,
          invoice_id: invoiceId,
          reason,
          status: 'POSTED',
          total_value: Money.toRupees(netGrandTotalPaise),
          total_value_paise: totalValuePaise,
          gst_paise: totalGstPaise,
          debit_note_id: debitNoteId,
          created_by: createdBy,
          posted_at: nowIso,
        },
      });

      // 5. Save Return Line Records (no hardcoded 'default-clinic')
      for (const pl of pendingLines) {
        const lineRecord = await dbMutate({
          table: 'purchase_return_lines',
          operation: 'INSERT',
          data: {
            id: pl.lineId,
            _local_id: pl.lineId,
            ...(resolvedClinicId ? { clinic_id: resolvedClinicId } : { clinic_id: null }),
            return_id: returnId,
            batch_id: pl.batch.id,
            medicine_id: pl.batch.medicine_id,
            quantity: pl.quantity,
            rate: Money.toRupees(pl.ratePaise),
          },
        });

        processedLines.push({
          id: lineRecord.id,
          return_id: returnId,
          medicine_id: pl.batch.medicine_id,
          medicine_name: pl.batch.medicine_name,
          batch_id: pl.batch.id,
          batch_number: pl.batch.batch_number,
          quantity: pl.quantity,
          rate_paise: pl.ratePaise,
          gst_rate: pl.gstRate,
          total_paise: pl.lineTotalPaise,
          notes: pl.notes || null,
        });
      }

      // 6. Generate Statutory Debit Note
      await dbMutate({
        table: 'debit_notes',
        operation: 'INSERT',
        data: {
          id: debitNoteId,
          _local_id: debitNoteId,
          organization_id: organizationId,
          store_id: storeId,
          supplier_id: supplierId,
          debit_note_number: debitNoteNumber,
          return_id: returnId,
          invoice_id: invoiceId,
          amount_paise: totalValuePaise,
          gst_paise: totalGstPaise,
          status: 'ISSUED',
          issued_at: nowIso,
          created_by: createdBy,
        },
      });

      // 7. Reconcile referenced purchase_invoice balance_due_paise if linked
      if (invoiceId) {
        const inv = await dbQueryOne<any>(
          `SELECT * FROM purchase_invoices WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0${lockSuffix}`,
          [invoiceId, invoiceId, organizationId]
        );
        if (inv) {
          const currentDue = inv.balance_due_paise != null ? Number(inv.balance_due_paise) : Number(inv.total_paise || 0);
          const newDue = Math.max(0, currentDue - netGrandTotalPaise);
          const newPayStatus = newDue <= 0 ? 'PAID' : (Number(inv.paid_amount_paise || 0) > 0 || newDue < Number(inv.total_paise || 0)) ? 'PARTIALLY_PAID' : inv.payment_status;
          await dbMutate({
            table: 'purchase_invoices',
            operation: 'UPDATE',
            data: {
              _local_id: inv._local_id || inv.id,
              balance_due_paise: newDue,
              payment_status: newPayStatus,
            },
            whereScope: { organization_id: organizationId },
          });
        }
      }

      // 8. Record DEBIT_NOTE in Supplier Payable Ledger (Reduces Liability)
      await SupplierPayableService.recordLedgerEntry({
        organizationId,
        storeId,
        supplierId,
        transactionType: 'DEBIT_NOTE',
        referenceId: debitNoteId,
        referenceNumber: debitNoteNumber,
        invoiceId,
        debitPaise: netGrandTotalPaise,
        creditPaise: 0,
        notes: `Debit Note ${debitNoteNumber} for Purchase Return ${returnNumber} (${reason})`,
        performedBy: createdBy,
      });

      return {
        ...returnHeader,
        lines: processedLines,
      } as any;
    });
  }

  /**
   * Fetch Purchase Return by ID
   */
  static async getPurchaseReturnById(id: string, organizationId: string): Promise<PurchaseReturnV2 | null> {
    const row = await dbQueryOne<any>(
      `SELECT pr.*, sup.name as supplier_name, dn.debit_note_number
       FROM purchase_returns pr
       LEFT JOIN suppliers sup ON sup.id = pr.supplier_id OR sup._local_id = pr.supplier_id
       LEFT JOIN debit_notes dn ON dn.id = pr.debit_note_id OR dn.return_id = pr.id
       WHERE (pr.id = ? OR pr._local_id = ?) AND pr.organization_id = ? AND pr._deleted = 0`,
      [id, id, organizationId]
    );

    if (!row) return null;

    const lines = await dbQuery<any>(
      `SELECT prl.*, mb.batch_number, m.name as medicine_name
       FROM purchase_return_lines prl
       LEFT JOIN medicine_batches mb ON mb.id = prl.batch_id OR mb._local_id = prl.batch_id
       LEFT JOIN medicines m ON m.id = prl.medicine_id OR m._local_id = prl.medicine_id
       WHERE prl.return_id = ? OR prl.return_id = ?`,
      [row.id, row._local_id || row.id]
    );

    return {
      ...row,
      lines,
    } as PurchaseReturnV2;
  }

  /**
   * List Purchase Returns
   */
  static async listPurchaseReturns(params: {
    organizationId: string;
    storeId?: string | null;
    supplierId?: string | null;
    limit?: number;
    offset?: number;
  }): Promise<{ data: PurchaseReturnV2[]; total: number }> {
    const { organizationId, storeId, supplierId } = params;
    const limit = Math.min(100, Math.max(1, Number(params.limit || 50)));
    const offset = Math.max(0, Number(params.offset || 0));

    let query = `
      SELECT pr.*, sup.name as supplier_name
      FROM purchase_returns pr
      LEFT JOIN suppliers sup ON sup.id = pr.supplier_id OR sup._local_id = pr.supplier_id
      WHERE pr.organization_id = ? AND pr._deleted = 0
    `;
    const values: any[] = [organizationId];

    if (storeId) {
      query += ` AND pr.store_id = ?`;
      values.push(storeId);
    }
    if (supplierId) {
      query += ` AND pr.supplier_id = ?`;
      values.push(supplierId);
    }

    const countRow = await dbQueryOne<{ total: number | string }>(`SELECT COUNT(*) as total FROM (${query}) AS subq`, values);
    const total = Number(countRow?.total || 0);

    query += ` ORDER BY pr.created_at DESC LIMIT ? OFFSET ?`;
    values.push(limit, offset);

    const rows = await dbQuery<any>(query, values);
    const data = await Promise.all(rows.map(r => this.getPurchaseReturnById(r.id, organizationId)));

    return { data: data.filter(Boolean) as PurchaseReturnV2[], total };
  }

  /**
   * List Debit Notes
   */
  static async listDebitNotes(params: {
    organizationId: string;
    supplierId?: string;
  }): Promise<DebitNote[]> {
    const { organizationId, supplierId } = params;
    let query = `
      SELECT dn.*, sup.name as supplier_name
      FROM debit_notes dn
      LEFT JOIN suppliers sup ON sup.id = dn.supplier_id OR sup._local_id = dn.supplier_id
      WHERE dn.organization_id = ? AND dn._deleted = 0
    `;
    const values: any[] = [organizationId];

    if (supplierId) {
      query += ` AND dn.supplier_id = ?`;
      values.push(supplierId);
    }

    query += ` ORDER BY dn.issued_at DESC`;
    return dbQuery<DebitNote>(query, values);
  }
}
