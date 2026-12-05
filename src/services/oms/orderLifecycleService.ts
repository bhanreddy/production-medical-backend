// orderLifecycleService.ts — Core Order Lifecycle & Orchestration Service
import { dbExecute, dbMutate, dbQuery, dbQueryOne, isPostgresActive, withDbTransaction } from '../../lib/repo';
import { v4 as uuidv4 } from 'uuid';
import { DocumentNumberingService } from '../documentNumbering';
import { OrderStateMachine } from './orderStateMachine';
import { OrderQuoteService } from './orderQuoteService';
import { FulfilmentEngine } from './fulfilmentEngine';
import { OrderReservationService } from './orderReservationService';
import { OrderPickupService } from './orderPickupService';
import { OrderEventService } from './orderEventService';
import { CustomerAddressService } from './customerAddressService';
import { LoyaltyEngine } from '../commercial/loyaltyEngine';
import { Money } from '../../lib/money';
import {
  Order,
  OrderItem,
  OrderStatus,
  OrderPrescriptionStatus,
  OrderPriority,
  OrderSource,
  OrderChannel,
  FulfilmentType,
  OrderCancellationReason,
} from '../../domain/orderTypes';
import { AppError } from '../../lib/appError';

export interface CreateOrderParams {
  organizationId: string;
  customerId: string;
  patientId?: string | null;
  source?: OrderSource;
  channel?: OrderChannel;
  fulfilmentType?: FulfilmentType;
  requestedStoreId?: string | null;
  addressId?: string | null;
  deliveryAddress?: {
    recipient_name: string;
    phone: string;
    address_line_1: string;
    address_line_2?: string;
    locality?: string;
    city: string;
    state: string;
    pincode: string;
    landmark?: string;
    latitude?: number;
    longitude?: number;
    delivery_instructions?: string;
  } | null;
  items: Array<{
    medicine_id: string;
    quantity: number;
    unit_type?: string;
    conversion_factor?: number;
    prescription_id?: string | null;
    prescription_item_id?: string | null;
    notes?: string;
  }>;
  couponCode?: string | null;
  redeemLoyaltyCredits?: number;
  customerNotes?: string | null;
  internalNotes?: string | null;
  priority?: OrderPriority;
  idempotencyKey?: string | null;
  prepaidPayment?: {
    tender_type: string;
    amount: number;
    reference_number?: string;
    provider?: string;
  } | null;
  createdBy?: string;
}

export class OrderLifecycleService {
  /**
   * Create an unconfirmed Draft order (no inventory reservation)
   */
  static async createDraftOrder(params: CreateOrderParams): Promise<{ orderId: string; order: Order; items: OrderItem[] }> {
    const {
      organizationId,
      customerId,
      patientId = null,
      source = 'MANUAL',
      channel = 'RETAIL',
      fulfilmentType = 'STORE_PICKUP',
      requestedStoreId = null,
      items,
      couponCode = null,
      redeemLoyaltyCredits = 0,
      customerNotes = null,
      internalNotes = null,
      priority = 'NORMAL',
      createdBy = 'SYSTEM',
    } = params;

    return withDbTransaction(async () => {
      const customer = await dbQueryOne<any>(
        `SELECT * FROM customers WHERE (id = ? OR _local_id = ?) AND _deleted = 0
           AND (organization_id = ? OR (organization_id IS NULL AND clinic_id IN (SELECT id FROM clinics WHERE organization_id = ?)))`,
        [customerId, customerId, organizationId, organizationId]
      );

      if (!customer) {
        throw new AppError(404, `Customer not found: ${customerId}`, 'CUSTOMER_NOT_FOUND');
      }

      const quote = await OrderQuoteService.generateQuote({
        organizationId,
        storeId: requestedStoreId,
        customerId,
        channel,
        fulfilmentType,
        items,
        couponCode,
        redeemLoyaltyCredits,
      });

      const orderId = uuidv4();
      const orderNumber = `DRAFT-${orderId.slice(0, 8).toUpperCase()}`;
      const nowIso = new Date().toISOString();

      const orderRecord = await dbMutate({
        table: 'orders',
        operation: 'INSERT',
        data: {
          id: orderId,
          _local_id: orderId,
          organization_id: organizationId,
          order_number: orderNumber,
          customer_id: customerId,
          patient_id: patientId,
          source,
          channel,
          fulfilment_type: fulfilmentType,
          requested_store_id: requestedStoreId,
          status: 'DRAFT',
          prescription_status: quote.hasPrescriptionMedication ? 'PENDING_REVIEW' : 'NOT_REQUIRED',
          payment_status: 'UNPAID',
          fulfilment_status: 'UNASSIGNED',
          priority,
          customer_notes: customerNotes,
          internal_notes: internalNotes,
          subtotal_paise: quote.subtotalPaise,
          subtotal: quote.subtotal,
          discount_total_paise: quote.discountTotalPaise,
          discount_total: quote.discountTotal,
          tax_total_paise: quote.taxTotalPaise,
          tax_total: quote.taxTotal,
          loyalty_redemption_paise: quote.loyaltyRedemptionPaise,
          loyalty_redemption_credits: quote.loyaltyRedemptionCredits,
          delivery_charge_paise: quote.deliveryChargePaise,
          delivery_charge: quote.deliveryCharge,
          round_off_paise: quote.roundOffPaise,
          round_off: quote.roundOff,
          grand_total_paise: quote.grandTotalPaise,
          grand_total: quote.grandTotal,
          quote_expires_at: quote.expiresAt,
          placed_at: nowIso,
          created_by: createdBy,
          created_at: nowIso,
          updated_at: nowIso,
        },
      });

      const insertedItems: OrderItem[] = [];
      for (const qLine of quote.commercialQuote.lines) {
        const origItem = items.find(i => i.medicine_id === qLine.medicineId);
        const itemId = uuidv4();
        const itemRecord = await dbMutate({
          table: 'order_items',
          operation: 'INSERT',
          data: {
            id: itemId,
            _local_id: itemId,
            order_id: orderId,
            organization_id: organizationId,
            medicine_id: qLine.medicineId,
            medicine_name: qLine.medicineName,
            requested_unit: qLine.unitType,
            conversion_factor: qLine.conversionFactor,
            requested_quantity: qLine.requestedQuantity,
            base_quantity: qLine.baseQuantity,
            fulfilled_quantity: 0,
            cancelled_quantity: 0,
            substituted_quantity: 0,
            prescription_required: (origItem as any)?.prescription_required || (origItem as any)?.prescription_id ? 1 : 0,
            prescription_item_id: origItem?.prescription_item_id || null,
            prescription_id: origItem?.prescription_id || null,
            mrp_paise: qLine.mrpPaise,
            unit_price_paise: qLine.effectiveUnitPricePaise || qLine.basePricePaise,
            discount_amount_paise: qLine.totalDiscountPaise || 0,
            taxable_amount_paise: qLine.taxableAmountPaise,
            tax_amount_paise: qLine.taxAmountPaise,
            gst_rate: qLine.gstRate,
            line_total_paise: qLine.lineTotalPaise,
            status: 'REQUESTED',
            notes: origItem?.notes || null,
            created_at: nowIso,
            updated_at: nowIso,
          },
        });
        insertedItems.push(itemRecord);
      }

      return { orderId, order: orderRecord, items: insertedItems };
    });
  }

  /**
   * Authoritative Order Confirmation Flow
   */
  static async confirmOrder(params: CreateOrderParams): Promise<{ orderId: string; orderNumber: string; order: Order; items: OrderItem[] }> {
    const {
      organizationId,
      customerId,
      patientId = null,
      source = 'MANUAL',
      channel = 'RETAIL',
      fulfilmentType = 'STORE_PICKUP',
      requestedStoreId = null,
      addressId = null,
      deliveryAddress = null,
      items,
      couponCode = null,
      redeemLoyaltyCredits = 0,
      customerNotes = null,
      internalNotes = null,
      priority = 'NORMAL',
      idempotencyKey = null,
      prepaidPayment = null,
      createdBy = 'SYSTEM',
    } = params;

    return withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';

      // 1. Idempotency Guard: If key provided, check for existing order
      if (idempotencyKey) {
        const existingOrder = await dbQueryOne<any>(
          `SELECT * FROM orders WHERE idempotency_key = ? AND organization_id = ? AND _deleted = 0${lockSuffix}`,
          [idempotencyKey, organizationId]
        );

        if (existingOrder) {
          const existingItems = await dbQuery<any>(
            'SELECT * FROM order_items WHERE order_id = ? AND _deleted = 0',
            [existingOrder.id]
          );
          return {
            orderId: existingOrder.id,
            orderNumber: existingOrder.order_number,
            order: existingOrder as Order,
            items: existingItems as OrderItem[],
          };
        }
      }

      // 2. Validate Customer
      const customer = await dbQueryOne<any>(
        `SELECT * FROM customers WHERE (id = ? OR _local_id = ?) AND _deleted = 0
           AND (organization_id = ? OR (organization_id IS NULL AND clinic_id IN (SELECT id FROM clinics WHERE organization_id = ?)))`,
        [customerId, customerId, organizationId, organizationId]
      );

      if (!customer) {
        throw new AppError(404, `Customer not found: ${customerId}`, 'CUSTOMER_NOT_FOUND');
      }

      // 3. Resolve & Validate Delivery Address for Home Delivery
      let resolvedAddress: any = null;
      if (fulfilmentType === 'HOME_DELIVERY') {
        if (addressId) {
          resolvedAddress = await CustomerAddressService.getAddressById(addressId, organizationId);
        } else if (deliveryAddress) {
          resolvedAddress = await CustomerAddressService.saveAddress({
            organizationId,
            customerId,
            recipientName: deliveryAddress.recipient_name,
            phone: deliveryAddress.phone,
            addressLine1: deliveryAddress.address_line_1,
            addressLine2: deliveryAddress.address_line_2,
            locality: deliveryAddress.locality,
            city: deliveryAddress.city,
            state: deliveryAddress.state,
            pincode: deliveryAddress.pincode,
            landmark: deliveryAddress.landmark,
            latitude: deliveryAddress.latitude,
            longitude: deliveryAddress.longitude,
            deliveryInstructions: deliveryAddress.delivery_instructions,
          });
        }

        if (!resolvedAddress) {
          throw new AppError(400, 'Valid delivery address is required for HOME_DELIVERY orders', 'ADDRESS_REQUIRED');
        }
      }

      // 4. Generate Server-Side Authoritative Commercial Quote
      const quote = await OrderQuoteService.generateQuote({
        organizationId,
        storeId: requestedStoreId,
        customerId,
        channel,
        fulfilmentType,
        items,
        couponCode,
        redeemLoyaltyCredits,
      });

      // 5. Prescription Safety Verification (ALL Rx-required items must have valid verified non-expired Rx)
      let prescriptionStatus: OrderPrescriptionStatus = 'NOT_REQUIRED';
      if (quote.hasPrescriptionMedication) {
        let allRxVerified = true;
        let sawRxItem = false;

        for (const it of items) {
          const medRow = await dbQueryOne<{ name: string; prescription_required?: number | boolean }>(
            'SELECT name, prescription_required FROM medicines WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0',
            [it.medicine_id, it.medicine_id, organizationId]
          );

          if (medRow?.prescription_required) {
            sawRxItem = true;
            let itemHasVerifiedRx = false;
            if (it.prescription_id) {
              const rx = await dbQueryOne<{ verification_status: string; status: string; valid_until?: string | null }>(
                `SELECT verification_status, status, valid_until FROM prescriptions
                 WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0`,
                [it.prescription_id, it.prescription_id, organizationId]
              );
              const notExpired = !rx?.valid_until || new Date(rx.valid_until).getTime() >= Date.now();
              if (rx?.verification_status === 'VERIFIED' && !['REJECTED', 'CANCELLED', 'EXPIRED'].includes(rx.status) && notExpired) {
                itemHasVerifiedRx = true;
              }
            }

            if (!itemHasVerifiedRx) {
              allRxVerified = false;
              break;
            }
          }
        }

        prescriptionStatus = sawRxItem && allRxVerified ? 'VERIFIED' : 'PENDING_REVIEW';
      }

      // 6. Select Best Eligible Fulfilment Location
      const selectedLocation = await FulfilmentEngine.selectBestLocation({
        organizationId,
        items,
        fulfilmentType,
        requestedStoreId,
        customerCoordinates: resolvedAddress?.latitude && resolvedAddress?.longitude
          ? { latitude: resolvedAddress.latitude, longitude: resolvedAddress.longitude }
          : null,
        pincode: resolvedAddress?.pincode || null,
        requireSingleStoreFulfilment: true,
      });

      const fulfilmentStoreId = selectedLocation.locationId;

      // 7. Atomic Order Creation, Coupon/Loyalty Commit & Inventory Reservation
      const orderId = uuidv4();
      const orderNumber = await DocumentNumberingService.generate({
        organizationId,
        storeId: fulfilmentStoreId,
        documentType: 'ORDER',
      });

      const nowIso = new Date().toISOString();

      // Reserve Coupon Count Atomically if a coupon was applied
      const appliedCouponId = quote.commercialQuote.couponValidation?.isValid
        ? quote.commercialQuote.couponValidation.coupon?.id
        : null;
      if (appliedCouponId) {
        const couponRow = await dbQueryOne<any>(
          `SELECT id, is_active, max_uses, current_uses, max_uses_per_customer
           FROM coupons WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0${lockSuffix}`,
          [appliedCouponId, appliedCouponId, organizationId]
        );
        if (!couponRow || !couponRow.is_active) {
          throw new AppError(409, 'Coupon is no longer active', 'COUPON_INACTIVE');
        }
        if (couponRow.max_uses != null && Number(couponRow.current_uses || 0) >= Number(couponRow.max_uses)) {
          throw new AppError(409, 'Coupon usage limit reached', 'USAGE_LIMIT_REACHED');
        }
        if (customerId && couponRow.max_uses_per_customer != null && Number(couponRow.max_uses_per_customer) > 0) {
          const custRed = await dbQueryOne<{ count: number }>(
            `SELECT COUNT(*) AS count FROM coupon_redemptions
             WHERE organization_id = ? AND coupon_id = ? AND customer_id = ? AND _deleted = 0`,
            [organizationId, couponRow.id, customerId]
          );
          if (Number(custRed?.count || 0) >= Number(couponRow.max_uses_per_customer)) {
            throw new AppError(409, 'Customer coupon limit reached', 'CUSTOMER_LIMIT_REACHED');
          }
        }
        const couponUpd = await dbExecute(
          `UPDATE coupons SET current_uses = COALESCE(current_uses, 0) + 1, updated_at = ?, _updated_at = ?
           WHERE id = ? AND organization_id = ? AND is_active = 1 AND (max_uses IS NULL OR COALESCE(current_uses, 0) < max_uses)`,
          [nowIso, nowIso, couponRow.id, organizationId]
        );
        if (!couponUpd.changes) {
          throw new AppError(409, 'Coupon usage limit reached', 'USAGE_LIMIT_REACHED');
        }
      }

      // Deduct Loyalty Credits Atomically if redeemed
      if (quote.commercialQuote.loyaltyCreditsRedeemed > 0 && customerId) {
        await LoyaltyEngine.recordTransaction({
          organizationId,
          customerId,
          transactionType: 'REDEEM',
          credits: -quote.commercialQuote.loyaltyCreditsRedeemed,
          monetaryValuePaise: quote.loyaltyRedemptionPaise,
          saleId: null,
          idempotencyKey: `order-redeem-${orderId}`,
          notes: `Loyalty credits redeemed on Order #${orderNumber}`,
        });
      }

      // Validate Prepaid Payment if provided
      let orderPaymentStatus = 'UNPAID';
      let prepaidAmtPaise = 0;
      if (prepaidPayment) {
        const rawAmt = Number(prepaidPayment.amount ?? quote.grandTotal);
        if (!Number.isFinite(rawAmt) || rawAmt <= 0) {
          throw new AppError(400, 'Prepaid payment amount must be positive', 'INVALID_PREPAID_AMOUNT');
        }
        prepaidAmtPaise = Money.toPaise(rawAmt);
        orderPaymentStatus = prepaidAmtPaise >= quote.grandTotalPaise ? 'PAID' : 'PARTIAL';
      }

      // Generate pickup code for Click & Collect / Store Pickup
      let pickupCode: string | null = null;
      let pickupCodeHash: string | null = null;
      if (fulfilmentType === 'STORE_PICKUP' || fulfilmentType === 'CLICK_COLLECT') {
        const codeGen = OrderPickupService.generatePickupCode();
        pickupCode = codeGen.code;
        pickupCodeHash = codeGen.hash;
      }

      // Initial Order Status
      const initialStatus: OrderStatus =
        prescriptionStatus === 'PENDING_REVIEW' ? 'PRESCRIPTION_PENDING' : 'CONFIRMED';

      await dbMutate({
        table: 'orders',
        operation: 'INSERT',
        data: {
          id: orderId,
          _local_id: orderId,
          organization_id: organizationId,
          order_number: orderNumber,
          customer_id: customerId,
          patient_id: patientId,
          source,
          channel,
          fulfilment_type: fulfilmentType,
          requested_store_id: requestedStoreId,
          fulfilment_store_id: fulfilmentStoreId,
          status: initialStatus,
          prescription_status: prescriptionStatus,
          payment_status: orderPaymentStatus,
          fulfilment_status: 'ASSIGNED',
          priority,
          customer_notes: customerNotes,
          internal_notes: internalNotes,
          subtotal_paise: quote.subtotalPaise,
          subtotal: quote.subtotal,
          discount_total_paise: quote.discountTotalPaise,
          discount_total: quote.discountTotal,
          tax_total_paise: quote.taxTotalPaise,
          tax_total: quote.taxTotal,
          loyalty_redemption_paise: quote.loyaltyRedemptionPaise,
          loyalty_redemption_credits: quote.commercialQuote.loyaltyCreditsRedeemed || 0,
          delivery_charge_paise: quote.deliveryChargePaise,
          delivery_charge: quote.deliveryCharge,
          round_off_paise: quote.roundOffPaise,
          round_off: quote.roundOff,
          grand_total_paise: quote.grandTotalPaise,
          grand_total: quote.grandTotal,
          pickup_code: pickupCode,
          pickup_code_hash: pickupCodeHash,
          idempotency_key: idempotencyKey,
          quote_expires_at: quote.expiresAt,
          placed_at: nowIso,
          confirmed_at: nowIso,
          created_by: createdBy,
          created_at: nowIso,
          updated_at: nowIso,
        },
      });

      // Insert Address Snapshot if Home Delivery
      if (resolvedAddress) {
        const snapId = uuidv4();
        await dbMutate({
          table: 'order_address_snapshots',
          operation: 'INSERT',
          data: {
            id: snapId,
            _local_id: snapId,
            order_id: orderId,
            organization_id: organizationId,
            address_id: resolvedAddress.id || null,
            recipient_name: resolvedAddress.recipient_name,
            phone: resolvedAddress.phone,
            address_line_1: resolvedAddress.address_line_1,
            address_line_2: resolvedAddress.address_line_2 || null,
            locality: resolvedAddress.locality || null,
            city: resolvedAddress.city,
            state: resolvedAddress.state,
            state_code: resolvedAddress.state_code || '36',
            pincode: resolvedAddress.pincode,
            landmark: resolvedAddress.landmark || null,
            latitude: resolvedAddress.latitude,
            longitude: resolvedAddress.longitude,
            delivery_instructions: resolvedAddress.delivery_instructions || null,
            created_at: nowIso,
          },
        });
      }

      // Save Commercial Snapshot
      await OrderQuoteService.saveCommercialSnapshot(orderId, organizationId, quote);

      // Insert Order Items
      const confirmedItems: OrderItem[] = [];
      const orderItemsToReserve: Array<{ orderItemId: string; medicineId: string; baseQuantity: number }> = [];

      for (const qLine of quote.commercialQuote.lines) {
        const origItem = items.find(i => i.medicine_id === qLine.medicineId);
        const itemId = uuidv4();
        const itemRecord = await dbMutate({
          table: 'order_items',
          operation: 'INSERT',
          data: {
            id: itemId,
            _local_id: itemId,
            order_id: orderId,
            organization_id: organizationId,
            medicine_id: qLine.medicineId,
            medicine_name: qLine.medicineName,
            requested_unit: qLine.unitType,
            conversion_factor: qLine.conversionFactor,
            requested_quantity: qLine.requestedQuantity,
            base_quantity: qLine.baseQuantity,
            fulfilled_quantity: 0,
            cancelled_quantity: 0,
            substituted_quantity: 0,
            prescription_required: (origItem as any)?.prescription_required || (origItem as any)?.prescription_id ? 1 : 0,
            prescription_item_id: origItem?.prescription_item_id || null,
            prescription_id: origItem?.prescription_id || null,
            mrp_paise: qLine.mrpPaise,
            unit_price_paise: qLine.effectiveUnitPricePaise || qLine.basePricePaise,
            discount_amount_paise: qLine.totalDiscountPaise || 0,
            taxable_amount_paise: qLine.taxableAmountPaise,
            tax_amount_paise: qLine.taxAmountPaise,
            gst_rate: qLine.gstRate,
            line_total_paise: qLine.lineTotalPaise,
            status: initialStatus === 'PRESCRIPTION_PENDING' ? 'PENDING_PRESCRIPTION' : 'CONFIRMED',
            notes: origItem?.notes || null,
            created_at: nowIso,
            updated_at: nowIso,
          },
        });
        confirmedItems.push(itemRecord);
        orderItemsToReserve.push({
          orderItemId: itemId,
          medicineId: qLine.medicineId,
          baseQuantity: qLine.baseQuantity,
        });
      }

      // Create Fulfilment Group Header
      const fulfilmentId = uuidv4();
      await dbMutate({
        table: 'order_fulfilments',
        operation: 'INSERT',
        data: {
          id: fulfilmentId,
          _local_id: fulfilmentId,
          order_id: orderId,
          organization_id: organizationId,
          fulfilment_group_number: 1,
          fulfilment_type: fulfilmentType,
          location_type: 'STORE',
          store_id: fulfilmentStoreId,
          status: 'ASSIGNED',
          priority,
          assigned_at: nowIso,
          created_at: nowIso,
          updated_at: nowIso,
        },
      });

      // Lock FEFO Inventory Reservations (unless blocked on prescription review)
      if (prescriptionStatus !== 'PENDING_REVIEW') {
        const allocations = await OrderReservationService.reserveOrderStock({
          orderId,
          organizationId,
          storeId: fulfilmentStoreId,
          items: orderItemsToReserve,
          createdBy,
        });

        for (const alloc of allocations) {
          const fiId = uuidv4();
          await dbMutate({
            table: 'order_fulfilment_items',
            operation: 'INSERT',
            data: {
              id: fiId,
              _local_id: fiId,
              fulfilment_id: fulfilmentId,
              order_id: orderId,
              order_item_id: alloc.orderItemId,
              organization_id: organizationId,
              medicine_id: alloc.medicineId,
              batch_id: alloc.batchId,
              quantity_allocated: alloc.quantityAllocated,
              quantity_picked: 0,
              quantity_packed: 0,
              reservation_id: alloc.reservationId,
              status: 'RESERVED',
              created_at: nowIso,
              updated_at: nowIso,
            },
          });
        }

        await dbExecute(
          "UPDATE order_items SET status = 'RESERVED', updated_at = ?, _updated_at = ? WHERE order_id = ? AND organization_id = ?",
          [nowIso, nowIso, orderId, organizationId]
        );

        await dbExecute(
          "UPDATE orders SET status = 'INVENTORY_RESERVED', fulfilment_status = 'RESERVED', updated_at = ?, _updated_at = ? WHERE id = ? AND organization_id = ?",
          [nowIso, nowIso, orderId, organizationId]
        );
      }

      // Record Prepaid Payment if provided
      if (prepaidPayment) {
        const pTxId = uuidv4();
        await dbMutate({
          table: 'payment_transactions',
          operation: 'INSERT',
          data: {
            id: pTxId,
            _local_id: pTxId,
            organization_id: organizationId,
            store_id: fulfilmentStoreId,
            order_id: orderId,
            tender_type: (prepaidPayment.tender_type || 'UPI').toUpperCase(),
            amount: Money.toRupees(prepaidAmtPaise),
            amount_paise: prepaidAmtPaise,
            currency: 'INR',
            reference_number: prepaidPayment.reference_number || `TXN-${pTxId.slice(0, 8).toUpperCase()}`,
            provider: prepaidPayment.provider || 'GATEWAY',
            status: 'COMPLETED',
            created_at: nowIso,
          },
        });
      }

      await OrderEventService.logEvent({
        orderId,
        fulfilmentId,
        organizationId,
        eventType: 'ORDER_CONFIRMED',
        fromStatus: 'CREATED',
        toStatus: prescriptionStatus === 'PENDING_REVIEW' ? 'PRESCRIPTION_PENDING' : 'CONFIRMED',
        actorId: createdBy,
        details: {
          orderNumber,
          fulfilmentStoreId,
          grandTotal: quote.grandTotal,
          hasPrescription: quote.hasPrescriptionMedication,
          isPrepaid: Boolean(prepaidPayment),
        },
        notes: `Order #${orderNumber} confirmed at ${selectedLocation.locationName}`,
      });

      const confirmedOrder = await dbQueryOne<Order>('SELECT * FROM orders WHERE id = ?', [orderId]);
      return {
        orderId: confirmedOrder!.id,
        orderNumber: confirmedOrder!.order_number,
        order: confirmedOrder!,
        items: confirmedItems,
      };
    });
  }

  /**
   * Cancel an order and safely release/refund
   */
  static async cancelOrder(params: {
    orderId: string;
    organizationId: string;
    reason?: OrderCancellationReason | string;
    cancelledByUserId: string;
  }): Promise<{ success: boolean; order: Order }> {
    const { orderId, organizationId, reason = 'CUSTOMER_REQUEST', cancelledByUserId } = params;

    return withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const order = await dbQueryOne<any>(
        `SELECT * FROM orders WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0${lockSuffix}`,
        [orderId, orderId, organizationId]
      );

      if (!order) {
        throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');
      }

      const cancelCheck = OrderStateMachine.canCancelOrder(order.status);
      if (!cancelCheck.allowed) {
        throw new AppError(400, cancelCheck.reason || 'Order cannot be cancelled', 'CANNOT_CANCEL_ORDER');
      }

      const nowIso = new Date().toISOString();

      // 1. Release all active inventory reservations
      await OrderReservationService.releaseOrderReservations(order.id, organizationId);

      // 2. Restore redeemed loyalty credits & reserved coupon count if not converted to sale
      if (Number(order.loyalty_redemption_credits || 0) > 0 && order.customer_id) {
        await LoyaltyEngine.recordTransaction({
          organizationId,
          customerId: order.customer_id,
          transactionType: 'REVERSAL',
          credits: Number(order.loyalty_redemption_credits),
          monetaryValuePaise: Number(order.loyalty_redemption_paise || 0),
          saleId: null,
          idempotencyKey: `order-cancel-${order.id}`,
          notes: `Loyalty credits restored on cancelled Order #${order.order_number}`,
        });
      }

      if (!order.sale_id) {
        const snap = await OrderQuoteService.getCommercialSnapshot(order.id, organizationId);
        const appliedCouponId = snap?.commercialQuote?.couponValidation?.isValid
          ? snap.commercialQuote.couponValidation.coupon?.id
          : null;
        if (appliedCouponId) {
          await dbExecute(
            `UPDATE coupons SET current_uses = CASE WHEN COALESCE(current_uses, 0) > 0 THEN current_uses - 1 ELSE 0 END, updated_at = ?, _updated_at = ? WHERE id = ? AND organization_id = ?`,
            [nowIso, nowIso, appliedCouponId, organizationId]
          );
        }
      }

      // 3. If prepaid, create refund record
      if (order.payment_status === 'PAID' || order.payment_status === 'PARTIALLY_PAID' || order.payment_status === 'PARTIAL') {
        const paymentTx = await dbQueryOne<any>(
          "SELECT * FROM payment_transactions WHERE order_id = ? AND organization_id = ? AND status = 'COMPLETED'",
          [order.id, organizationId]
        );

        const refundId = uuidv4();
        const refundAmtPaise = paymentTx?.amount_paise || order.grand_total_paise || Math.round(Number(order.grand_total || 0) * 100);
        await dbMutate({
          table: 'order_refunds',
          operation: 'INSERT',
          data: {
            id: refundId,
            _local_id: refundId,
            order_id: order.id,
            organization_id: organizationId,
            payment_transaction_id: paymentTx?.id || null,
            amount_paise: refundAmtPaise,
            amount: Money.toRupees(refundAmtPaise),
            reason: `Order cancelled: ${reason}`,
            status: 'PENDING',
            refund_reference: `REF-${refundId.slice(0, 8).toUpperCase()}`,
            processed_by: cancelledByUserId,
            processed_at: nowIso,
            created_at: nowIso,
            updated_at: nowIso,
          },
        });

        await dbExecute(
          "UPDATE orders SET payment_status = 'REFUND_PENDING' WHERE id = ? AND organization_id = ?",
          [order.id, organizationId]
        );

        await OrderEventService.logEvent({
          orderId: order.id,
          organizationId,
          eventType: 'REFUND_INITIATED',
          actorId: cancelledByUserId,
          details: {
            refundAmount: Money.toRupees(refundAmtPaise),
            reason,
          },
          notes: `Refund of ₹${Money.toRupees(refundAmtPaise)} initiated for cancelled prepaid order`,
        });
      }

      // 4. Mark Order as CANCELLED
      await dbMutate({
        table: 'orders',
        operation: 'UPDATE',
        data: {
          id: order.id,
          status: 'CANCELLED',
          fulfilment_status: 'CANCELLED',
          cancelled_at: nowIso,
          cancellation_reason: reason,
          updated_at: nowIso,
        },
        whereScope: { organization_id: organizationId },
      });

      await dbExecute(
        "UPDATE order_items SET status = 'CANCELLED', updated_at = ?, _updated_at = ? WHERE order_id = ? AND organization_id = ?",
        [nowIso, nowIso, order.id, organizationId]
      );

      await dbExecute(
        "UPDATE order_fulfilments SET status = 'CANCELLED', cancelled_at = ?, cancellation_reason = ?, updated_at = ?, _updated_at = ? WHERE order_id = ? AND organization_id = ?",
        [nowIso, reason, nowIso, nowIso, order.id, organizationId]
      );

      await OrderEventService.logEvent({
        orderId: order.id,
        organizationId,
        eventType: 'CANCELLED',
        fromStatus: order.status,
        toStatus: 'CANCELLED',
        actorId: cancelledByUserId,
        details: { reason },
        notes: `Order cancelled. Reason: ${reason}`,
      });

      const updated = await dbQueryOne<Order>('SELECT * FROM orders WHERE id = ?', [order.id]);
      return { success: true, order: updated! };
    });
  }

  /**
   * Reassign fulfilment store
   */
  static async reassignFulfilmentStore(params: {
    orderId: string;
    organizationId: string;
    targetStoreId: string;
    reassignedByUserId: string;
    reason?: string;
  }): Promise<{ success: boolean; order: Order }> {
    const { orderId, organizationId, targetStoreId, reassignedByUserId, reason = 'MANUAL_REASSIGNMENT' } = params;

    return withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const order = await dbQueryOne<any>(
        `SELECT * FROM orders WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0${lockSuffix}`,
        [orderId, orderId, organizationId]
      );

      if (!order) throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');

      if (order.status === 'COMPLETED' || order.status === 'CANCELLED' || order.status === 'READY_FOR_PICKUP') {
        throw new AppError(400, `Cannot reassign order in status '${order.status}'`, 'CANNOT_REASSIGN_ORDER');
      }

      const targetStore = await dbQueryOne<any>(
        'SELECT * FROM stores WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0',
        [targetStoreId, targetStoreId, organizationId]
      );

      if (!targetStore) throw new AppError(404, 'Target store not found', 'STORE_NOT_FOUND');

      const nowIso = new Date().toISOString();

      // 1. Release old store reservations
      await OrderReservationService.releaseOrderReservations(order.id, organizationId);

      // 2. Clear old fulfilment items
      await dbExecute('DELETE FROM order_fulfilment_items WHERE order_id = ? AND organization_id = ?', [order.id, organizationId]);

      // 3. Query items to reserve at new store
      const items = await dbQuery<any>(
        "SELECT * FROM order_items WHERE order_id = ? AND _deleted = 0 AND status != 'CANCELLED'",
        [order.id]
      );

      const itemsToReserve = items.map(it => ({
        orderItemId: it.id,
        medicineId: it.medicine_id,
        baseQuantity: Number(it.base_quantity || it.requested_quantity || 1),
      }));

      // 4. Reserve stock at new store
      const newAllocations = await OrderReservationService.reserveOrderStock({
        orderId: order.id,
        organizationId,
        storeId: targetStore.id,
        items: itemsToReserve,
        createdBy: reassignedByUserId,
      });

      // 5. Update fulfilment header and re-insert items
      const fulfilment = await dbQueryOne<any>(
        'SELECT id FROM order_fulfilments WHERE order_id = ? AND organization_id = ?',
        [order.id, organizationId]
      );

      if (fulfilment) {
        await dbExecute(
          'UPDATE order_fulfilments SET store_id = ?, updated_at = ?, _updated_at = ? WHERE id = ?',
          [targetStore.id, nowIso, nowIso, fulfilment.id]
        );

        for (const alloc of newAllocations) {
          const fiId = uuidv4();
          await dbMutate({
            table: 'order_fulfilment_items',
            operation: 'INSERT',
            data: {
              id: fiId,
              _local_id: fiId,
              fulfilment_id: fulfilment.id,
              order_id: order.id,
              order_item_id: alloc.orderItemId,
              organization_id: organizationId,
              medicine_id: alloc.medicineId,
              batch_id: alloc.batchId,
              quantity_allocated: alloc.quantityAllocated,
              quantity_picked: 0,
              quantity_packed: 0,
              reservation_id: alloc.reservationId,
              status: 'RESERVED',
              created_at: nowIso,
              updated_at: nowIso,
            },
          });
        }
      }

      // 6. Update order header
      await dbMutate({
        table: 'orders',
        operation: 'UPDATE',
        data: {
          id: order.id,
          fulfilment_store_id: targetStore.id,
          updated_at: nowIso,
        },
        whereScope: { organization_id: organizationId },
      });

      await OrderEventService.logEvent({
        orderId: order.id,
        organizationId,
        eventType: 'FULFILMENT_REASSIGNED',
        actorId: reassignedByUserId,
        details: {
          previousStoreId: order.fulfilment_store_id,
          newStoreId: targetStore.id,
          newStoreName: targetStore.name,
          reason,
        },
        notes: `Fulfilment reassigned to store ${targetStore.name}. Reason: ${reason}`,
      });

      const updated = await dbQueryOne<Order>('SELECT * FROM orders WHERE id = ?', [order.id]);
      return { success: true, order: updated! };
    });
  }

  /**
   * Resume a PRESCRIPTION_PENDING order after pharmacist prescription verification, reserving FEFO stock atomically.
   */
  static async resumeAfterPrescriptionVerification(params: {
    orderId: string;
    organizationId: string;
    verifiedByUserId: string;
    prescriptionId?: string;
  }): Promise<{ success: boolean; order: Order }> {
    const { orderId, organizationId, verifiedByUserId, prescriptionId } = params;

    return withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const order = await dbQueryOne<any>(
        `SELECT * FROM orders WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0${lockSuffix}`,
        [orderId, orderId, organizationId]
      );
      if (!order) throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');
      if (order.status !== 'PRESCRIPTION_PENDING') {
        throw new AppError(409, `Order is in status '${order.status}', not 'PRESCRIPTION_PENDING'`, 'INVALID_ORDER_STATE');
      }

      const items = await dbQuery<any>(
        "SELECT * FROM order_items WHERE order_id = ? AND organization_id = ? AND _deleted = 0 AND status != 'CANCELLED'",
        [order.id, organizationId]
      );

      for (const it of items) {
        if (it.prescription_required || prescriptionId || it.prescription_id) {
          const rxIdToCheck = it.prescription_id || prescriptionId;
          if (!rxIdToCheck) {
            throw new AppError(400, `Verified prescription ID required for item ${it.medicine_name}`, 'PRESCRIPTION_REQUIRED');
          }
          const rx = await dbQueryOne<any>(
            'SELECT verification_status, status, valid_until FROM prescriptions WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0 LIMIT 1',
            [rxIdToCheck, rxIdToCheck, organizationId]
          );
          if (!rx || rx.verification_status !== 'VERIFIED' || ['REJECTED', 'CANCELLED', 'EXPIRED'].includes(rx.status)) {
            throw new AppError(409, `Linked prescription is not verified for dispensing (${rx?.verification_status || 'MISSING'})`, 'PRESCRIPTION_NOT_VERIFIED');
          }
          if (rx.valid_until && new Date(rx.valid_until).getTime() < Date.now()) {
            throw new AppError(409, 'Linked prescription has expired', 'RX_EXPIRED');
          }
          if (!it.prescription_id && prescriptionId) {
            await dbExecute(
              'UPDATE order_items SET prescription_id = ? WHERE id = ? AND organization_id = ?',
              [prescriptionId, it.id, organizationId]
            );
          }
        }
      }

      const storeId = order.fulfilment_store_id || order.requested_store_id;
      if (!storeId) {
        throw new AppError(400, 'Order has no assigned fulfilment store', 'STORE_REQUIRED');
      }

      const nowIso = new Date().toISOString();
      const fulfilment = await dbQueryOne<any>(
        'SELECT id FROM order_fulfilments WHERE order_id = ? AND organization_id = ?',
        [order.id, organizationId]
      );

      const itemsToReserve = items.map((it) => ({
        orderItemId: it.id,
        medicineId: it.medicine_id,
        baseQuantity: Number(it.base_quantity || it.requested_quantity || 1),
      }));

      const allocations = await OrderReservationService.reserveOrderStock({
        orderId: order.id,
        organizationId,
        storeId,
        items: itemsToReserve,
        createdBy: verifiedByUserId,
      });

      if (fulfilment) {
        for (const alloc of allocations) {
          const fiId = uuidv4();
          await dbMutate({
            table: 'order_fulfilment_items',
            operation: 'INSERT',
            data: {
              id: fiId,
              _local_id: fiId,
              fulfilment_id: fulfilment.id,
              order_id: order.id,
              order_item_id: alloc.orderItemId,
              organization_id: organizationId,
              medicine_id: alloc.medicineId,
              batch_id: alloc.batchId,
              quantity_allocated: alloc.quantityAllocated,
              quantity_picked: 0,
              quantity_packed: 0,
              reservation_id: alloc.reservationId,
              status: 'RESERVED',
              created_at: nowIso,
              updated_at: nowIso,
            },
          });
        }
      }

      await dbExecute(
        "UPDATE order_items SET status = 'RESERVED', updated_at = ?, _updated_at = ? WHERE order_id = ? AND organization_id = ?",
        [nowIso, nowIso, order.id, organizationId]
      );

      await dbExecute(
        "UPDATE orders SET status = 'INVENTORY_RESERVED', prescription_status = 'VERIFIED', fulfilment_status = 'RESERVED', updated_at = ?, _updated_at = ? WHERE id = ? AND organization_id = ?",
        [nowIso, nowIso, order.id, organizationId]
      );

      await OrderEventService.logEvent({
        orderId: order.id,
        organizationId,
        eventType: 'PRESCRIPTION_VERIFIED',
        fromStatus: 'PRESCRIPTION_PENDING',
        toStatus: 'INVENTORY_RESERVED',
        actorId: verifiedByUserId,
        details: { prescriptionId: prescriptionId || null },
        notes: 'Order resumed and inventory reserved following prescription verification',
      });

      const updated = await dbQueryOne<Order>('SELECT * FROM orders WHERE id = ?', [order.id]);
      return { success: true, order: updated! };
    });
  }
}
