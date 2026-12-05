// orderToSaleConverter.ts — Atomic Order to Sale Conversion Pipeline
import { dbExecute, dbMutate, dbQuery, dbQueryOne, isPostgresActive, isUuid, withDbTransaction } from '../../lib/repo';
import { v4 as uuidv4 } from 'uuid';
import { DocumentNumberingService } from '../documentNumbering';
import { InventoryPositionService } from '../inventoryPosition';
import { InventoryReservationService } from '../inventory/inventoryReservationService';
import { FEFOEngine } from '../fefoEngine';
import { LoyaltyEngine } from '../commercial/loyaltyEngine';
import { DispensingEngine } from '../prescription/dispensingEngine';
import { OrderEventService } from './orderEventService';
import { OrderQuoteService } from './orderQuoteService';
import { Money } from '../../lib/money';
import { AppError } from '../../lib/appError';

export interface ConvertOrderToSaleParams {
  orderId: string;
  organizationId: string;
  storeId?: string | null;
  counterId?: string | null;
  terminalId?: string | null;
  servedByUserId: string;
  payments?: Array<{
    tender_type: string;
    amount: number;
    reference_number?: string;
  }>;
}

export class OrderToSaleConverter {
  /**
   * Convert fulfilled order into final canonical Sale
   */
  static async convertToSale(params: ConvertOrderToSaleParams): Promise<{ saleId: string; invoiceNumber: string; sale: any }> {
    const {
      orderId,
      organizationId,
      storeId = null,
      counterId = null,
      terminalId = null,
      servedByUserId,
      payments = [],
    } = params;

    return withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const order = await dbQueryOne<any>(
        `SELECT * FROM orders WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0${lockSuffix}`,
        [orderId, orderId, organizationId]
      );

      if (!order) {
        throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');
      }

      // Idempotency: If order already converted to sale, return existing sale
      if (order.sale_id) {
        const existingSale = await dbQueryOne<any>(
          'SELECT * FROM sales WHERE (id = ? OR _local_id = ?) AND organization_id = ?',
          [order.sale_id, order.sale_id, organizationId]
        );
        if (existingSale) {
          return {
            saleId: existingSale.id,
            invoiceNumber: existingSale.invoice_number,
            sale: existingSale,
          };
        }
      }

      if (['DRAFT', 'CREATED', 'VALIDATING', 'PRESCRIPTION_PENDING', 'CANCELLED', 'FAILED', 'COMPLETED'].includes(order.status)) {
        throw new AppError(409, `Cannot convert order in status '${order.status}' to sale`, 'INVALID_ORDER_STATE_FOR_SALE');
      }

      if (order.prescription_status === 'PENDING_REVIEW' || order.prescription_status === 'REJECTED') {
        throw new AppError(400, `Cannot convert order to sale: Prescription status is '${order.prescription_status}'`, 'PRESCRIPTION_NOT_VERIFIED');
      }

      const effectiveStoreId = storeId || order.fulfilment_store_id || order.requested_store_id;
      if (!effectiveStoreId) {
        throw new AppError(400, 'Store ID required for sale conversion', 'STORE_REQUIRED');
      }

      const orderItems = await dbQuery<any>(
        "SELECT * FROM order_items WHERE order_id = ? AND organization_id = ? AND _deleted = 0 AND status != 'CANCELLED'",
        [order.id, organizationId]
      );

      if (orderItems.length === 0) {
        throw new AppError(400, 'No active items in order to convert to sale', 'EMPTY_ORDER_ITEMS');
      }

      // Retrieve fulfilment batch allocations
      const fulfilmentItems = await dbQuery<any>(
        'SELECT * FROM order_fulfilment_items WHERE order_id = ? AND organization_id = ? AND _deleted = 0',
        [order.id, organizationId]
      );

      const saleId = uuidv4();
      const invoiceNumber = await DocumentNumberingService.generate({
        organizationId,
        storeId: effectiveStoreId,
        documentType: 'SALE_INVOICE',
      });

      const nowIso = new Date().toISOString();

      // Recompute authoritative fulfilled amounts if short-picked
      let hasShortage = false;
      let effectiveSubtotalPaise = 0;
      let effectiveDiscountPaise = 0;
      let effectiveTaxPaise = 0;
      let effectiveLineTotalSumPaise = 0;

      const resolvedItems: Array<{ item: any; qty: number; allocs: any[]; lineTotalPaise: number; discountPaise: number; taxablePaise: number; taxPaise: number }> = [];

      for (const item of orderItems) {
        const wasExplicitlyPickedOrShort =
          item.status === 'PICKED' ||
          item.status === 'PARTIALLY_FULFILLED' ||
          (item.fulfilled_quantity != null && Number(item.fulfilled_quantity) > 0);
        const qty = wasExplicitlyPickedOrShort
          ? Number(item.fulfilled_quantity || 0)
          : Number(item.requested_quantity || 1);

        if (qty <= 0) {
          hasShortage = true;
          const allocsForSkipped = fulfilmentItems.filter(fi => fi.order_item_id === item.id);
          for (const alloc of allocsForSkipped) {
            if (alloc.reservation_id) {
              await InventoryReservationService.releaseReservation(alloc.reservation_id, organizationId);
            }
          }
          continue;
        }

        const reqQty = Math.max(1, Number(item.requested_quantity || 1));
        if (qty !== reqQty) {
          hasShortage = true;
        }
        const ratio = qty === reqQty ? 1 : qty / reqQty;
        const lineTotalPaise = Math.round(Number(item.line_total_paise || 0) * ratio);
        const discountPaise = Math.round(Number(item.discount_amount_paise || 0) * ratio);
        const taxablePaise = Math.round(Number(item.taxable_amount_paise || 0) * ratio);
        const taxPaise = Math.round(Number(item.tax_amount_paise || 0) * ratio);

        effectiveSubtotalPaise += Number(item.unit_price_paise || 0) * qty;
        effectiveDiscountPaise += discountPaise;
        effectiveTaxPaise += taxPaise;
        effectiveLineTotalSumPaise += lineTotalPaise;

        resolvedItems.push({
          item,
          qty,
          allocs: fulfilmentItems.filter(fi => fi.order_item_id === item.id),
          lineTotalPaise,
          discountPaise,
          taxablePaise,
          taxPaise,
        });
      }

      if (resolvedItems.length === 0) {
        throw new AppError(409, 'All order items had zero fulfilled quantity', 'ZERO_FULFILLED_QUANTITY');
      }

      const grandTotalPaise = hasShortage
        ? Math.max(0, effectiveLineTotalSumPaise + Number(order.delivery_charge_paise || 0) - Number(order.loyalty_redemption_paise || 0))
        : Number(order.grand_total_paise || Math.round(Number(order.grand_total || 0) * 100));
      const grandTotal = Money.toRupees(grandTotalPaise);

      // Resolve authoritative clinic_id for sales, sale_items, and stock_ledger NOT NULL / RLS guarantees
      let resolvedClinicId: string | null = order.clinic_id || null;
      if (!resolvedClinicId && effectiveStoreId) {
        const storeRow = await dbQueryOne<{ clinic_id: string | null }>(
          'SELECT clinic_id FROM stores WHERE (id = ? OR _local_id = ?) AND organization_id = ? LIMIT 1',
          [effectiveStoreId, effectiveStoreId, organizationId]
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

      // Resolve payments BEFORE inserting sales/payment_transactions so payment_transactions FK finds parent sale
      const existingPaymentTxs = await dbQuery<any>(
        "SELECT * FROM payment_transactions WHERE order_id = ? AND organization_id = ? AND status = 'COMPLETED'",
        [order.id, organizationId]
      );

      let settledPaidPaise = 0;
      for (const p of existingPaymentTxs) {
        if (String(p.tender_type || '').toUpperCase() === 'CREDIT') continue;
        settledPaidPaise += Number(p.amount_paise || Math.round(Number(p.amount || 0) * 100));
      }

      const plannedPaymentTxs: Array<{
        tender_type: string;
        amount: number;
        amount_paise: number;
        reference_number: string | null;
      }> = [];

      if (payments && payments.length > 0) {
        for (const p of payments) {
          const rawAmt = Number(p.amount || 0);
          if (!Number.isFinite(rawAmt) || rawAmt <= 0) {
            throw new AppError(400, 'Payment amount must be greater than zero', 'INVALID_PAYMENT_AMOUNT');
          }
          const amtPaise = Money.toPaise(rawAmt);
          const tenderType = String(p.tender_type || 'CASH').toUpperCase();
          if (tenderType !== 'CREDIT') {
            settledPaidPaise += amtPaise;
          }
          plannedPaymentTxs.push({
            tender_type: tenderType,
            amount: Money.toRupees(amtPaise),
            amount_paise: amtPaise,
            reference_number: p.reference_number || null,
          });
        }
      } else if (existingPaymentTxs.length === 0) {
        settledPaidPaise = grandTotalPaise;
        plannedPaymentTxs.push({
          tender_type: 'CASH',
          amount: grandTotal,
          amount_paise: grandTotalPaise,
          reference_number: null,
        });
      }

      const balanceDuePaise = Math.max(0, grandTotalPaise - settledPaidPaise);
      if (balanceDuePaise > 0 && !order.customer_id) {
        throw new AppError(400, 'Anonymous credit orders cannot be converted without payment', 'INCOMPLETE_PAYMENT');
      }

      const salePaymentStatus = balanceDuePaise === 0 ? 'paid' : settledPaidPaise > 0 ? 'partial' : 'credit';
      const orderPaymentStatus = balanceDuePaise === 0 ? 'PAID' : settledPaidPaise > 0 ? 'PARTIAL' : 'UNPAID';
      const allowedSaleModes = new Set(['cash', 'upi', 'card', 'credit', 'mixed']);
      let salePaymentMode = 'cash';
      if (plannedPaymentTxs.length > 1 || (plannedPaymentTxs.length > 0 && existingPaymentTxs.length > 0)) {
        salePaymentMode = 'mixed';
      } else if (plannedPaymentTxs.length === 1) {
        const lower = plannedPaymentTxs[0].tender_type.toLowerCase();
        salePaymentMode = allowedSaleModes.has(lower) ? lower : 'cash';
      } else if (existingPaymentTxs.length > 1) {
        salePaymentMode = 'mixed';
      } else if (existingPaymentTxs.length === 1) {
        const lower = String(existingPaymentTxs[0].tender_type || 'upi').toLowerCase();
        salePaymentMode = allowedSaleModes.has(lower) ? lower : 'upi';
      }

      if (balanceDuePaise > 0 && order.customer_id) {
        const custRow = await dbQueryOne<{ id: string; outstanding_balance?: number; credit_limit?: number }>(
          `SELECT id, outstanding_balance, credit_limit FROM customers WHERE (id = ? OR _local_id = ?) AND _deleted = 0${lockSuffix}`,
          [order.customer_id, order.customer_id]
        );
        if (custRow) {
          const creditLimitPaise = Money.toPaise(Number(custRow.credit_limit || 0));
          const outstandingPaise = Money.toPaise(Number(custRow.outstanding_balance || 0));
          if (creditLimitPaise > 0 && outstandingPaise + balanceDuePaise > creditLimitPaise) {
            throw new AppError(409, 'Customer credit limit would be exceeded', 'CREDIT_LIMIT_EXCEEDED');
          }
          await dbExecute(
            isPostgresActive()
              ? 'UPDATE customers SET outstanding_balance = COALESCE(outstanding_balance, 0) + ? WHERE id = ?'
              : 'UPDATE customers SET outstanding_balance = COALESCE(outstanding_balance, 0) + ?, _updated_at = ? WHERE id = ?',
            isPostgresActive()
              ? [Money.toRupees(balanceDuePaise), custRow.id]
              : [Money.toRupees(balanceDuePaise), nowIso, custRow.id]
          );
        }
      }

      // Insert Sale Master BEFORE payment_transactions (FK payment_transactions.sale_id -> sales.id)
      const saleRecord = await dbMutate({
        table: 'sales',
        operation: 'INSERT',
        data: {
          id: saleId,
          _local_id: saleId,
          organization_id: organizationId,
          store_id: effectiveStoreId,
          counter_id: counterId,
          terminal_id: terminalId,
          ...(resolvedClinicId ? { clinic_id: resolvedClinicId } : {}),
          customer_id: order.customer_id,
          order_id: order.id,
          invoice_number: invoiceNumber,
          prescription_required: isPostgresActive()
            ? order.prescription_status !== 'NOT_REQUIRED'
            : (order.prescription_status !== 'NOT_REQUIRED' ? 1 : 0),
          subtotal: hasShortage ? Money.toRupees(effectiveSubtotalPaise) : Number(order.subtotal || 0),
          discount: hasShortage ? Money.toRupees(effectiveDiscountPaise) : Number(order.discount_total || 0),
          gst_amount: hasShortage ? Money.toRupees(effectiveTaxPaise) : Number(order.tax_total || 0),
          net_amount: grandTotal,
          grand_total: grandTotal,
          paid_amount: Money.toRupees(Math.min(settledPaidPaise, grandTotalPaise)),
          balance_due: Money.toRupees(balanceDuePaise),
          payment_mode: salePaymentMode,
          payment_status: salePaymentStatus,
          served_by: servedByUserId,
          created_at: nowIso,
        },
      });

      if (plannedPaymentTxs.length > 0) {
        for (const tx of plannedPaymentTxs) {
          const pTxId = uuidv4();
          await dbMutate({
            table: 'payment_transactions',
            operation: 'INSERT',
            data: {
              id: pTxId,
              _local_id: pTxId,
              organization_id: organizationId,
              store_id: effectiveStoreId,
              terminal_id: terminalId,
              sale_id: saleId,
              order_id: order.id,
              tender_type: tx.tender_type,
              amount: tx.amount,
              amount_paise: tx.amount_paise,
              currency: 'INR',
              reference_number: tx.reference_number,
              status: 'COMPLETED',
              created_at: nowIso,
            },
          });
        }
      } else if (existingPaymentTxs.length > 0) {
        await dbExecute(
          isPostgresActive()
            ? 'UPDATE payment_transactions SET sale_id = ?, updated_at = ? WHERE order_id = ? AND organization_id = ?'
            : 'UPDATE payment_transactions SET sale_id = ?, updated_at = ?, _updated_at = ? WHERE order_id = ? AND organization_id = ?',
          isPostgresActive()
            ? [saleId, nowIso, order.id, organizationId]
            : [saleId, nowIso, nowIso, order.id, organizationId]
        );
      }

      // Insert Sale Items and Deduct Inventory (fallback to live FEFO allocation if fulfilment allocations missing)
      for (const resolved of resolvedItems) {
        const { item, qty, allocs: allocsForItem, lineTotalPaise, discountPaise, taxablePaise, taxPaise } = resolved;
        const saleItemId = uuidv4();

        const effectiveAllocs: Array<{ allocQty: number; targetBatchId: string; reservation_id?: string | null }> = [];
        const activeAllocRows = allocsForItem.filter((a) => a.status !== 'CANCELLED');
        if (activeAllocRows.length > 0) {
          for (const a of activeAllocRows) {
            const q = a.quantity_picked != null && (item.status === 'PICKED' || item.status === 'PARTIALLY_FULFILLED')
              ? Number(a.quantity_picked)
              : Number(a.quantity_allocated || qty);
            if (q > 0 && a.batch_id) {
              effectiveAllocs.push({ allocQty: q, targetBatchId: a.batch_id, reservation_id: a.reservation_id });
            } else if (a.reservation_id) {
              await InventoryReservationService.releaseReservation(a.reservation_id, organizationId);
            }
          }
        }
        if (effectiveAllocs.length === 0) {
          const fefoPlan = await FEFOEngine.planAllocations({
            organizationId,
            storeId: effectiveStoreId,
            medicineId: item.medicine_id,
            requestedQuantity: qty,
          });
          for (const fa of fefoPlan.allocations) {
            effectiveAllocs.push({ allocQty: fa.allocatedQuantity, targetBatchId: fa.batchId, reservation_id: null });
          }
        }

        const primaryBatchId = effectiveAllocs[0]?.targetBatchId || null;

        await dbMutate({
          table: 'sale_items',
          operation: 'INSERT',
          data: {
            id: saleItemId,
            _local_id: saleItemId,
            organization_id: organizationId,
            store_id: effectiveStoreId,
            ...(resolvedClinicId ? { clinic_id: resolvedClinicId } : {}),
            sale_id: saleId,
            medicine_id: item.medicine_id,
            batch_id: primaryBatchId,
            quantity: qty,
            unit_type: item.requested_unit || 'STRIP',
            conversion_factor: Number(item.conversion_factor || 1.0),
            base_quantity: qty * Number(item.conversion_factor || 1.0),
            mrp_paise: Number(item.mrp_paise || 0),
            unit_price_paise: Number(item.unit_price_paise || 0),
            discount_amount_paise: discountPaise,
            taxable_amount_paise: taxablePaise,
            tax_amount_paise: taxPaise,
            unit_price: Number(item.unit_price_paise || 0) / 100,
            mrp: Number(item.mrp_paise || 0) / 100,
            gst_rate: Number(item.gst_rate || 12.0),
            total: lineTotalPaise / 100,
            is_prescription_required: isPostgresActive()
              ? Boolean(item.prescription_required)
              : (item.prescription_required ? 1 : 0),
            created_at: nowIso,
          },
        });

        // Deduct inventory & Consume Reservations for each allocated batch
        for (const alloc of effectiveAllocs) {
          const { allocQty, targetBatchId } = alloc;

          if (targetBatchId) {
            // Deduct physical batch stock atomically
            const batchRow = await dbQueryOne<any>(
              `SELECT id, quantity_remaining, mrp, purchase_price FROM medicine_batches WHERE (id = ? OR _local_id = ?) AND organization_id = ?${lockSuffix}`,
              [targetBatchId, targetBatchId, organizationId]
            );

            if (!batchRow || Number(batchRow.quantity_remaining || 0) < allocQty) {
              throw new AppError(409, 'Insufficient physical batch stock during order-to-sale conversion', 'INSUFFICIENT_BATCH_STOCK');
            }

            const batchUpd = await dbExecute(
              'UPDATE medicine_batches SET quantity_remaining = quantity_remaining - ? WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND quantity_remaining >= ?',
              [allocQty, targetBatchId, targetBatchId, organizationId, allocQty]
            );
            if (!batchUpd.changes) {
              throw new AppError(409, 'Concurrent batch stock deduction conflict', 'BATCH_STOCK_CONFLICT');
            }

            // Record sale batch allocation
            const allocId = uuidv4();
            await dbMutate({
              table: 'sale_batch_allocations',
              operation: 'INSERT',
              data: {
                id: allocId,
                _local_id: allocId,
                organization_id: organizationId,
                store_id: effectiveStoreId,
                sale_id: saleId,
                sale_item_id: saleItemId,
                medicine_id: item.medicine_id,
                batch_id: targetBatchId,
                allocated_quantity: allocQty,
                base_quantity: allocQty,
                unit_type: item.requested_unit || 'STRIP',
                unit_price: batchRow.mrp || 0,
                cost_price: batchRow.purchase_price || 0,
                created_at: nowIso,
              },
            });

            // Consume Inventory Reservation first so available = on_hand - reserved remains accurate
            if (alloc.reservation_id) {
              await InventoryReservationService.consumeReservation(alloc.reservation_id, organizationId);
            }

            // Deduct store Inventory Position if position exists
            const posParams: unknown[] = [organizationId, item.medicine_id];
            let posWhere = `organization_id = ? AND medicine_id = ? AND location_type = 'STORE'`;
            if (targetBatchId) {
              posWhere += ' AND batch_id = ?';
              posParams.push(targetBatchId);
            } else {
              posWhere += ' AND batch_id IS NULL';
            }
            if (effectiveStoreId) {
              posWhere += ' AND store_id = ?';
              posParams.push(effectiveStoreId);
            } else {
              posWhere += ' AND store_id IS NULL';
            }
            const posExists = await dbQueryOne(`SELECT id FROM inventory_positions WHERE ${posWhere}`, posParams);
            if (posExists) {
              await InventoryPositionService.adjustStock({
                organizationId,
                medicineId: item.medicine_id,
                batchId: targetBatchId,
                locationType: 'STORE',
                storeId: effectiveStoreId,
                quantityDelta: -allocQty,
              });
            }

            // Write Immutable Stock Ledger entry
            const ledgerId = uuidv4();
            await dbMutate({
              table: 'stock_ledger',
              operation: 'INSERT',
              data: {
                id: ledgerId,
                _local_id: ledgerId,
                organization_id: organizationId,
                store_id: effectiveStoreId,
                ...(resolvedClinicId ? { clinic_id: resolvedClinicId } : {}),
                location_type: 'STORE',
                medicine_id: item.medicine_id,
                batch_id: targetBatchId,
                movement_type: 'SALE',
                quantity_delta: -allocQty,
                unit_cost_paise: Number(item.unit_price_paise || 0),
                reference_type: 'ORDER_CONVERTED_SALE',
                reference_id: saleId,
                notes: `Sale completed from Order #${order.order_number}`,
                created_by: servedByUserId,
                created_at: nowIso,
              },
            });

            // Prescription Dispensing Event via canonical DispensingEngine when valid Rx IDs linked
            if (item.prescription_id && item.prescription_item_id && isUuid(item.prescription_id) && isUuid(item.prescription_item_id)) {
              await DispensingEngine.recordDispensing({
                organizationId,
                storeId: effectiveStoreId,
                terminalId,
                prescriptionId: item.prescription_id,
                prescriptionItemId: item.prescription_item_id,
                saleId,
                saleItemId,
                productId: item.medicine_id,
                batchId: targetBatchId,
                quantityDispensed: allocQty,
                baseUnitQuantity: allocQty,
                dispensedBy: servedByUserId,
              });
            }
          }
        }
      }

      // Settle Coupon Redemption record if coupon was reserved on confirmation
      const commercialSnap = await OrderQuoteService.getCommercialSnapshot(order.id, organizationId);
      const appliedCouponId = commercialSnap?.commercialQuote?.couponValidation?.isValid
        ? commercialSnap.commercialQuote.couponValidation.coupon?.id
        : null;
      if (appliedCouponId) {
        const existingRed = await dbQueryOne(
          'SELECT id FROM coupon_redemptions WHERE sale_id = ? AND organization_id = ? AND _deleted = 0',
          [saleId, organizationId]
        );
        if (!existingRed) {
          const redemptionId = uuidv4();
          await dbMutate({
            table: 'coupon_redemptions',
            operation: 'INSERT',
            data: {
              id: redemptionId,
              _local_id: redemptionId,
              organization_id: organizationId,
              coupon_id: appliedCouponId,
              customer_id: order.customer_id || null,
              sale_id: saleId,
              discount_amount_paise: Number(commercialSnap?.commercialQuote?.couponDiscountPaise || 0),
              redeemed_at: nowIso,
            },
          });
        }
      }

      // Settle Loyalty Earning (net of loyalty redemption portion)
      if (order.customer_id) {
        const eligibleSpendPaise = Math.max(0, grandTotalPaise - Number(order.loyalty_redemption_paise || 0));
        const earnCalc = await LoyaltyEngine.calculateEarning({
          organizationId,
          customerId: order.customer_id,
          eligibleSpendPaise,
        });

        if (earnCalc.creditsEarned > 0) {
          await LoyaltyEngine.recordTransaction({
            organizationId,
            customerId: order.customer_id,
            transactionType: 'EARN',
            credits: earnCalc.creditsEarned,
            monetaryValuePaise: eligibleSpendPaise,
            saleId,
            notes: `Loyalty earned on Sale #${invoiceNumber}`,
          });
        }
      }

      // Update Order Status to COMPLETED and link sale_id
      await dbMutate({
        table: 'orders',
        operation: 'UPDATE',
        data: {
          id: order.id,
          sale_id: saleId,
          status: 'COMPLETED',
          fulfilment_status: 'HANDED_OVER',
          payment_status: orderPaymentStatus,
          completed_at: nowIso,
          updated_at: nowIso,
        },
        whereScope: { organization_id: organizationId },
      });

      await dbExecute(
        "UPDATE order_fulfilments SET status = 'HANDED_OVER', completed_at = ?, updated_at = ?, _updated_at = ? WHERE order_id = ? AND organization_id = ?",
        [nowIso, nowIso, nowIso, order.id, organizationId]
      );

      await OrderEventService.logEvent({
        orderId: order.id,
        organizationId,
        eventType: 'COMPLETED',
        fromStatus: order.status,
        toStatus: 'COMPLETED',
        actorId: servedByUserId,
        details: {
          saleId,
          invoiceNumber,
          grandTotal,
        },
        notes: `Order #${order.order_number} completed and converted to Invoice #${invoiceNumber}`,
      });

      return { saleId, invoiceNumber, sale: saleRecord };
    });
  }
}
