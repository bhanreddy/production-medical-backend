import { v4 as uuidv4 } from 'uuid';
import { AppError } from '../lib/appError';
import { Money } from '../lib/money';
import { dbExecute, dbMutate, dbQuery, dbQueryOne, isPostgresActive, joinIdOrLocal, withDbTransaction } from '../lib/repo';
import { DocumentNumberingService } from './documentNumbering';
import { InventoryPositionService } from './inventoryPosition';
import { LoyaltyEngine } from './commercial/loyaltyEngine';

export type ReturnReasonCode =
  | 'CUSTOMER_RETURN'
  | 'WRONG_ITEM'
  | 'DAMAGED'
  | 'BILLING_ERROR'
  | 'QUALITY_ISSUE'
  | 'OTHER';

export type RefundMethod =
  | 'CASH'
  | 'UPI'
  | 'CARD'
  | 'STORE_CREDIT'
  | 'ORIGINAL_TENDER';

export interface ReturnItemInput {
  sale_item_id: string;
  quantity: number;
  reason_code: ReturnReasonCode;
  notes?: string;
}

export interface ProcessReturnParams {
  originalSaleId: string;
  items: ReturnItemInput[];
  refundMethod: RefundMethod;
  refundReference?: string;
  organizationId: string;
  storeId: string;
  counterId?: string | null;
  terminalId?: string | null;
  performedBy: string;
  supervisorAuthId?: string;
}

export class ReturnsEngine {
  /**
   * Generates a return quote validating tenant ownership and cumulative remaining returnable quantities.
   */
  static async quoteReturn(params: {
    originalSaleId: string;
    items: ReturnItemInput[];
    organizationId?: string;
    storeId?: string;
  }) {
    const { originalSaleId, items, organizationId, storeId } = params;

    if (!items || items.length === 0) {
      throw new AppError(400, 'At least one return item is required', 'EMPTY_RETURN_ITEMS');
    }

    const origSale = await dbQueryOne<any>(
      `SELECT * FROM sales
       WHERE (id = ? OR _local_id = ?) AND _deleted = 0
         ${organizationId ? 'AND organization_id = ?' : ''}
         ${storeId ? 'AND store_id = ?' : ''}
       LIMIT 1`,
      [
        originalSaleId,
        originalSaleId,
        ...(organizationId ? [organizationId] : []),
        ...(storeId ? [storeId] : []),
      ],
    );

    if (!origSale) {
      throw new AppError(404, 'Original invoice not found', 'ORIGINAL_SALE_NOT_FOUND');
    }

    if (origSale.is_return === true || origSale.is_return === 1 || Number(origSale.is_return) === 1) {
      throw new AppError(400, 'Cannot create a return against a credit/return invoice', 'CANNOT_RETURN_A_RETURN');
    }

    const origSaleId = origSale.id || origSale._local_id;

    const commercialSnapshot = await dbQueryOne<any>(
      'SELECT * FROM sale_commercial_snapshots WHERE sale_id = ? LIMIT 1',
      [origSaleId],
    );

    // Fetch already-returned quantities across all non-deleted prior returns of this sale
    const priorReturnedRows = await dbQuery<{ sale_item_id?: string; medicine_id: string; batch_id?: string; ret_qty: number }>(
      `SELECT si.sale_item_id, si.medicine_id, si.batch_id, SUM(ABS(si.quantity)) AS ret_qty
       FROM sale_items si
       JOIN sales s ON ${joinIdOrLocal('si.sale_id', 's.id', 's._local_id')}
       WHERE s.return_of = ? AND s._deleted = 0 AND si._deleted = 0
       GROUP BY si.sale_item_id, si.medicine_id, si.batch_id`,
      [origSaleId],
    );

    const priorBySaleItem = new Map<string, number>();
    for (const row of priorReturnedRows) {
      if (row.sale_item_id) {
        priorBySaleItem.set(
          String(row.sale_item_id),
          (priorBySaleItem.get(String(row.sale_item_id)) || 0) + Number(row.ret_qty || 0),
        );
      }
    }

    const requestedCumulativeByItem = new Map<string, number>();
    const quoteLines: any[] = [];
    let totalRefundPaise = 0;

    for (const retItem of items) {
      const origItem = await dbQueryOne<any>(
        'SELECT * FROM sale_items WHERE (id = ? OR _local_id = ?) AND sale_id = ? AND _deleted = 0 LIMIT 1',
        [retItem.sale_item_id, retItem.sale_item_id, origSaleId],
      );

      if (!origItem) {
        throw new AppError(404, `Sale item ${retItem.sale_item_id} not found in invoice`, 'SALE_ITEM_NOT_FOUND');
      }

      if (!Number.isFinite(retItem.quantity) || retItem.quantity <= 0) {
        throw new AppError(400, 'Return quantity must be > 0', 'INVALID_RETURN_QUANTITY');
      }

      const itemKey = String(origItem.id || origItem._local_id);
      const alreadyReturned = priorBySaleItem.get(itemKey) || 0;
      const inRequestSoFar = requestedCumulativeByItem.get(itemKey) || 0;
      const remainingReturnable = Number(origItem.quantity || 0) - alreadyReturned - inRequestSoFar;

      if (retItem.quantity > remainingReturnable) {
        throw new AppError(
          409,
          `Return quantity (${retItem.quantity}) exceeds remaining returnable quantity (${Math.max(0, remainingReturnable)}) for item ${itemKey}`,
          'RETURN_QUANTITY_EXCEEDS_PURCHASE',
        );
      }

      requestedCumulativeByItem.set(itemKey, inRequestSoFar + retItem.quantity);

      const unitPrice = Number(origItem.unit_price || 0);
      const discountPct = Number(origItem.discount_pct || 0);
      const effectiveUnitPrice = Money.round2(unitPrice * (1 - discountPct / 100));
      const lineRefund = Money.round2(effectiveUnitPrice * retItem.quantity);
      const lineRefundPaise = Money.toPaise(lineRefund);

      totalRefundPaise += lineRefundPaise;

      quoteLines.push({
        saleItemId: itemKey,
        medicineId: origItem.medicine_id,
        batchId: origItem.batch_id,
        purchasedQuantity: origItem.quantity,
        alreadyReturnedQuantity: alreadyReturned,
        remainingReturnableQuantity: remainingReturnable - retItem.quantity,
        returnQuantity: retItem.quantity,
        unitPrice,
        discountPct,
        gstRate: Number(origItem.gst_rate || 0),
        mrp: Number(origItem.mrp || unitPrice),
        effectiveUnitPrice,
        lineRefund,
        lineRefundPaise,
        reasonCode: retItem.reason_code,
      });
    }

    const totalRefund = Money.toRupees(totalRefundPaise);

    return {
      originalInvoiceNumber: origSale.invoice_number,
      commercialSnapshot,
      lines: quoteLines,
      totalRefund,
      totalRefundPaise,
    };
  }

  /**
   * Processes a return transaction atomically inside a DB transaction with row locks.
   */
  static async processReturn(params: ProcessReturnParams) {
    const {
      originalSaleId,
      items,
      refundMethod,
      refundReference,
      organizationId,
      storeId,
      counterId = null,
      terminalId = null,
      performedBy,
    } = params;

    return await withDbTransaction(async () => {
      // Lock the original sale row to prevent concurrent over-returns
      const origSale = await dbQueryOne<any>(
        `SELECT * FROM sales
         WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND store_id = ? AND _deleted = 0
         LIMIT 1 FOR UPDATE`,
        [originalSaleId, originalSaleId, organizationId, storeId],
      );

      if (!origSale) {
        throw new AppError(404, 'Original invoice not found in this store', 'ORIGINAL_SALE_NOT_FOUND');
      }

      const quote = await this.quoteReturn({
        originalSaleId: origSale.id || origSale._local_id,
        items,
        organizationId,
        storeId,
      });

      const returnSaleId = uuidv4();
      const origSalePk = origSale.id || origSale._local_id;

      // 1. Generate Return Invoice Number & Credit Note Number
      const returnDocNumber = await DocumentNumberingService.generate({
        organizationId,
        storeId,
        documentType: 'SALE_RETURN',
      });

      const creditNoteNumber = await DocumentNumberingService.generate({
        organizationId,
        storeId,
        documentType: 'CREDIT_NOTE',
      });

      // Adjust balance_due first if the original sale still carried unpaid customer credit
      const origBalanceDue = Math.max(0, Number(origSale.balance_due || 0));
      const creditOffset = Math.min(origBalanceDue, quote.totalRefund);
      const netCashRefund = Money.subtract(quote.totalRefund, creditOffset);

      if (creditOffset > 0) {
        const nextBalanceDue = Money.subtract(origBalanceDue, creditOffset);
        await dbMutate({
          table: 'sales',
          operation: 'UPDATE',
          data: {
            _local_id: origSale._local_id || origSale.id,
            balance_due: nextBalanceDue,
            payment_status: nextBalanceDue === 0 ? 'paid' : origSale.payment_status,
          },
        });
        if (origSale.customer_id) {
          await dbQueryOne(
            `SELECT id FROM customers
             WHERE (id = ? OR _local_id = ?) AND _deleted = 0
               AND (organization_id = ? OR clinic_id IN (SELECT id FROM clinics WHERE organization_id = ?) OR clinic_id = ?)
             LIMIT 1${isPostgresActive() ? ' FOR UPDATE' : ''}`,
            [origSale.customer_id, origSale.customer_id, organizationId, organizationId, organizationId],
          );
          await dbExecute(
            `UPDATE customers
             SET outstanding_balance = MAX(0, COALESCE(outstanding_balance, 0) - ?)
             WHERE (id = ? OR _local_id = ?)
               AND (organization_id = ? OR clinic_id IN (SELECT id FROM clinics WHERE organization_id = ?) OR clinic_id = ?)`,
            [creditOffset, origSale.customer_id, origSale.customer_id, organizationId, organizationId, organizationId],
          );
        }
      }

      // 2. Insert Return Sale
      await dbMutate({
        table: 'sales',
        operation: 'INSERT',
        data: {
          id: returnSaleId,
          _local_id: returnSaleId,
          organization_id: organizationId,
          store_id: storeId,
          counter_id: counterId,
          terminal_id: terminalId,
          clinic_id: origSale.clinic_id,
          customer_id: origSale.customer_id,
          invoice_number: returnDocNumber,
          credit_note_number: creditNoteNumber,
          subtotal: -quote.totalRefund,
          grand_total: -quote.totalRefund,
          net_amount: -quote.totalRefund,
          paid_amount: -netCashRefund,
          balance_due: 0,
          payment_mode: refundMethod.toLowerCase(),
          payment_status: 'returned',
          is_return: 1,
          return_of: origSalePk,
          served_by: performedBy,
        },
      });

      // 3. Process Return Items, Inventory Restorations & Stock Ledger
      const returnedItems = [];
      for (const qLine of quote.lines) {
        const returnItemId = uuidv4();
        const itemRecord = await dbMutate({
          table: 'sale_items',
          operation: 'INSERT',
          data: {
            id: returnItemId,
            _local_id: returnItemId,
            organization_id: organizationId,
            store_id: storeId,
            clinic_id: origSale.clinic_id,
            sale_id: returnSaleId,
            medicine_id: qLine.medicineId,
            batch_id: qLine.batchId,
            quantity: -qLine.returnQuantity,
            unit_price: qLine.unitPrice,
            mrp: qLine.mrp,
            discount_pct: qLine.discountPct,
            gst_rate: qLine.gstRate,
            total: -qLine.lineRefund,
            reason: qLine.reasonCode,
            sale_item_id: qLine.saleItemId,
          },
        });
        returnedItems.push(itemRecord);

        // Restore batch stock atomically (supports multi-batch allocations from original sale item)
        const allocRows = await dbQuery<any>(
          `SELECT * FROM sale_batch_allocations
           WHERE sale_item_id = ? AND organization_id = ? AND _deleted = 0
           ORDER BY id ASC`,
          [qLine.saleItemId, organizationId],
        );

        const batchesToRestore: Array<{ batchId: string; qty: number }> = [];
        if (allocRows.length > 0) {
          let remainingToRestore = qLine.returnQuantity;
          for (const alloc of allocRows) {
            if (remainingToRestore <= 0) break;
            const allocBatchId = alloc.batch_id;
            const restoredRow = await dbQueryOne<{ restored: number }>(
              `SELECT COALESCE(SUM(sl.quantity_delta), 0) AS restored
               FROM stock_ledger sl
               JOIN sales rs ON ${
                 isPostgresActive()
                   ? '(sl.reference_id::text = rs.id::text OR sl.reference_id::text = rs._local_id)'
                   : '(sl.reference_id = rs.id OR sl.reference_id = rs._local_id)'
               }
               WHERE rs.return_of = ? AND sl.batch_id = ? AND sl.movement_type = 'SALE_RETURN' AND rs._deleted = 0 AND sl._deleted = 0`,
              [origSalePk, allocBatchId],
            );
            const maxAlloc = Math.max(0, Number(alloc.allocated_quantity || 0) - Number(restoredRow?.restored || 0));
            const restoreForBatch = Math.min(remainingToRestore, maxAlloc);
            if (restoreForBatch > 0) {
              batchesToRestore.push({ batchId: allocBatchId, qty: restoreForBatch });
              remainingToRestore -= restoreForBatch;
            }
          }
          if (remainingToRestore > 0 && qLine.batchId) {
            batchesToRestore.push({ batchId: qLine.batchId, qty: remainingToRestore });
          }
        } else if (qLine.batchId) {
          batchesToRestore.push({ batchId: qLine.batchId, qty: qLine.returnQuantity });
        }

        for (const restore of batchesToRestore) {
          await dbExecute(
            'UPDATE medicine_batches SET quantity_remaining = quantity_remaining + ? WHERE id = ? OR _local_id = ?',
            [restore.qty, restore.batchId, restore.batchId],
          );

          await InventoryPositionService.adjustStock({
            organizationId,
            medicineId: qLine.medicineId,
            batchId: restore.batchId,
            locationType: 'STORE',
            storeId,
            quantityDelta: restore.qty,
          });

          const batchRow = await dbQueryOne<{ quantity_remaining?: number }>(
            'SELECT quantity_remaining FROM medicine_batches WHERE id = ? OR _local_id = ? LIMIT 1',
            [restore.batchId, restore.batchId],
          );

          await dbMutate({
            table: 'stock_ledger',
            operation: 'INSERT',
            data: {
              id: uuidv4(),
              organization_id: organizationId,
              store_id: storeId,
              counter_id: counterId,
              terminal_id: terminalId,
              clinic_id: origSale.clinic_id,
              medicine_id: qLine.medicineId,
              batch_id: restore.batchId,
              movement_type: 'SALE_RETURN',
              quantity_delta: restore.qty,
              balance_after: Number(batchRow?.quantity_remaining || 0),
              reference_id: returnSaleId,
              notes: `Return: ${qLine.reasonCode} from invoice ${origSale.invoice_number}`,
              performed_by: performedBy,
            },
          });
        }
      }

      // 4. Record Refund Payment Transaction
      const paymentTxId = uuidv4();
      await dbMutate({
        table: 'payment_transactions',
        operation: 'INSERT',
        data: {
          id: paymentTxId,
          _local_id: paymentTxId,
          organization_id: organizationId,
          store_id: storeId,
          terminal_id: terminalId,
          sale_id: origSalePk,
          return_id: returnSaleId,
          tender_type: refundMethod,
          amount: -netCashRefund,
          amount_paise: -Money.toPaise(netCashRefund),
          reference_number: refundReference || creditNoteNumber,
          status: 'REFUNDED',
          provider: 'MANUAL_CONFIRMED',
        },
      });

      // 5. Reverse Loyalty Points Earning & Restore Redeemed Value
      if (origSale.customer_id) {
        const origGrandTotal = Number(origSale.grand_total || origSale.net_amount || 1);
        const returnRatio = origGrandTotal > 0 ? Math.min(1.0, quote.totalRefund / origGrandTotal) : 1.0;
        await LoyaltyEngine.processReturnReversal({
          organizationId,
          customerId: origSale.customer_id,
          originalSaleId: origSalePk,
          returnId: returnSaleId,
          returnRatio,
        });
      }

      return {
        returnSaleId,
        returnInvoiceNumber: returnDocNumber,
        creditNoteNumber,
        totalRefund: quote.totalRefund,
        creditOffset,
        netCashRefund,
        refundMethod,
        items: returnedItems,
      };
    });
  }
}
