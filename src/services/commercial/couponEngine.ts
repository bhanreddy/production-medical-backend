import { v4 as uuidv4 } from 'uuid';
import { AppError } from '../../lib/appError';
import { Money } from '../../lib/money';
import { dbExecute, dbMutate, dbQuery, dbQueryOne, isPostgresActive, withDbTransaction } from '../../lib/repo';
import { Coupon, CouponValidationResult } from '../../domain/commercialTypes';

export interface ValidateCouponContext {
  organizationId: string;
  storeId?: string | null;
  customerId?: string | null;
  code: string;
  cartSubtotalPaise: number;
  eligibleMedicineIds?: string[];
  lineSubtotals?: Array<{ medicineId: string; subtotalPaise: number }>;
  isOffline?: boolean;
  asOfDate?: Date;
}

export class CouponEngine {
  static async validateCoupon(context: ValidateCouponContext): Promise<CouponValidationResult> {
    const {
      organizationId,
      storeId,
      customerId,
      code,
      cartSubtotalPaise,
      eligibleMedicineIds = [],
      lineSubtotals,
      isOffline = false,
      asOfDate = new Date(),
    } = context;

    if (!code || !code.trim()) {
      return {
        isValid: false,
        statusCode: 'INVALID',
        message: 'No coupon code provided',
        discountAmountPaise: 0,
      };
    }

    const cleanCode = code.trim().toUpperCase();

    const couponRow = await dbQueryOne<any>(
      `SELECT * FROM coupons
       WHERE UPPER(code) = ?
         AND organization_id = ?
         AND _deleted = 0
       LIMIT 1`,
      [cleanCode, organizationId],
    );

    if (!couponRow || !couponRow.is_active) {
      return {
        isValid: false,
        statusCode: 'INVALID',
        message: `Coupon code '${cleanCode}' is invalid or inactive`,
        discountAmountPaise: 0,
      };
    }

    const coupon: Coupon = {
      ...couponRow,
      eligible_stores:
        typeof couponRow.eligible_stores === 'string'
          ? JSON.parse(couponRow.eligible_stores || '[]')
          : couponRow.eligible_stores || [],
      eligible_products:
        typeof couponRow.eligible_products === 'string'
          ? JSON.parse(couponRow.eligible_products || '[]')
          : couponRow.eligible_products || [],
    };

    if (isOffline && (coupon.coupon_type === 'ONE_TIME' || coupon.max_uses === 1)) {
      return {
        isValid: false,
        statusCode: 'ONLINE_REQUIRED',
        message: 'One-time coupon requires online server validation to prevent double-spending',
        discountAmountPaise: 0,
        coupon,
      };
    }

    const nowIso = asOfDate.toISOString();

    if (coupon.start_at && new Date(coupon.start_at).toISOString() > nowIso) {
      return {
        isValid: false,
        statusCode: 'NOT_STARTED',
        message: `Coupon '${cleanCode}' is not active yet (starts on ${new Date(coupon.start_at).toLocaleDateString()})`,
        discountAmountPaise: 0,
        coupon,
      };
    }

    if (coupon.end_at && new Date(coupon.end_at).toISOString() < nowIso) {
      return {
        isValid: false,
        statusCode: 'EXPIRED',
        message: `Coupon '${cleanCode}' expired on ${new Date(coupon.end_at).toLocaleDateString()}`,
        discountAmountPaise: 0,
        coupon,
      };
    }

    if (coupon.max_uses != null && Number(coupon.current_uses || 0) >= Number(coupon.max_uses)) {
      return {
        isValid: false,
        statusCode: 'USAGE_LIMIT_REACHED',
        message: `Coupon '${cleanCode}' maximum usage limit has been reached`,
        discountAmountPaise: 0,
        coupon,
      };
    }

    if (coupon.customer_id && coupon.customer_id !== customerId) {
      return {
        isValid: false,
        statusCode: 'CUSTOMER_NOT_ELIGIBLE',
        message: `Coupon '${cleanCode}' is exclusive to a specific customer`,
        discountAmountPaise: 0,
        coupon,
      };
    }

    const maxCustomerUses = Number(coupon.max_uses_per_customer ?? 1);
    if (customerId && maxCustomerUses > 0) {
      const cId = couponRow.id || couponRow._local_id || '';
      const cLocalId = couponRow._local_id || couponRow.id || '';
      const cCode = couponRow.code || cleanCode;
      const redemptionsCountRow = await dbQueryOne<{ count: number }>(
        isPostgresActive()
          ? `SELECT COUNT(*) AS count FROM coupon_redemptions
             WHERE organization_id = ?
               AND coupon_id::text IN (?, ?, ?)
               AND customer_id = ?
               AND _deleted = 0`
          : `SELECT COUNT(*) AS count FROM coupon_redemptions
             WHERE organization_id = ?
               AND (coupon_id = ? OR coupon_id = ? OR coupon_id = ?)
               AND customer_id = ?
               AND _deleted = 0`,
        [organizationId, cId, cLocalId, cCode, customerId],
      );

      const pastUses = Number(redemptionsCountRow?.count || 0);
      if (pastUses >= maxCustomerUses) {
        return {
          isValid: false,
          statusCode: 'CUSTOMER_LIMIT_REACHED',
          message: `You have already used coupon '${cleanCode}' the maximum allowed times (${maxCustomerUses})`,
          discountAmountPaise: 0,
          coupon,
        };
      }
    }

    const eligibleStores = Array.isArray(coupon.eligible_stores) ? coupon.eligible_stores : [];
    if (eligibleStores.length > 0 && (!storeId || !eligibleStores.includes(storeId))) {
      return {
        isValid: false,
        statusCode: 'STORE_NOT_ELIGIBLE',
        message: `Coupon '${cleanCode}' is not applicable at this store location`,
        discountAmountPaise: 0,
        coupon,
      };
    }

    const eligibleProducts = Array.isArray(coupon.eligible_products) ? coupon.eligible_products : [];
    if (eligibleProducts.length > 0) {
      const hasMatchingProduct = eligibleMedicineIds.some((medId) => eligibleProducts.includes(medId));
      if (!hasMatchingProduct) {
        return {
          isValid: false,
          statusCode: 'PRODUCT_NOT_ELIGIBLE',
          message: `Coupon '${cleanCode}' requires eligible promotional items in cart`,
          discountAmountPaise: 0,
          coupon,
        };
      }
    }

    if (coupon.min_spend_paise > 0 && cartSubtotalPaise < coupon.min_spend_paise) {
      const minSpendRs = Money.toRupees(coupon.min_spend_paise);
      return {
        isValid: false,
        statusCode: 'MINIMUM_CART_NOT_MET',
        message: `Cart subtotal (₹${Money.toRupees(cartSubtotalPaise)}) is below minimum spend requirement (₹${minSpendRs}) for coupon '${cleanCode}'`,
        discountAmountPaise: 0,
        coupon,
      };
    }

    let discountBasePaise = cartSubtotalPaise;
    if (eligibleProducts.length > 0 && Array.isArray(lineSubtotals) && lineSubtotals.length > 0) {
      discountBasePaise = lineSubtotals
        .filter((l) => eligibleProducts.includes(l.medicineId))
        .reduce((sum, l) => sum + Math.max(0, l.subtotalPaise), 0);
    }

    let discountPaise = 0;
    if (coupon.discount_type === 'FLAT') {
      discountPaise = Math.min(Money.toPaise(coupon.discount_value), discountBasePaise);
    } else if (coupon.discount_type === 'PERCENTAGE') {
      discountPaise = Math.round((discountBasePaise * Number(coupon.discount_value)) / 100);
    }

    if (coupon.max_discount_paise != null && coupon.max_discount_paise > 0) {
      discountPaise = Math.min(discountPaise, coupon.max_discount_paise);
    }

    discountPaise = Math.max(0, Math.min(discountPaise, discountBasePaise));

    return {
      isValid: true,
      statusCode: 'VALID',
      message: `Coupon '${cleanCode}' applied successfully! Savings: ₹${Money.toRupees(discountPaise)}`,
      discountAmountPaise: discountPaise,
      coupon,
    };
  }

  /**
   * Atomically locks the coupon row, re-verifies usage caps, and records redemption.
   */
  static async redeemCoupon(params: {
    organizationId: string;
    couponId: string;
    customerId?: string | null;
    saleId: string;
    discountAmountPaise: number;
  }) {
    const { organizationId, couponId, customerId = null, saleId, discountAmountPaise } = params;

    return await withDbTransaction(async () => {
      const existing = await dbQueryOne(
        'SELECT * FROM coupon_redemptions WHERE sale_id = ? AND organization_id = ? AND _deleted = 0 LIMIT 1',
        [saleId, organizationId],
      );
      if (existing) return existing;

      const coupon = await dbQueryOne<any>(
        'SELECT * FROM coupons WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0 LIMIT 1 FOR UPDATE',
        [couponId, couponId, organizationId],
      );
      if (!coupon || !coupon.is_active) {
        throw new AppError(409, 'Coupon is no longer active', 'COUPON_INACTIVE');
      }
      if (coupon.max_uses != null && Number(coupon.current_uses || 0) >= Number(coupon.max_uses)) {
        throw new AppError(409, 'Coupon usage limit reached', 'USAGE_LIMIT_REACHED');
      }

      if (customerId && coupon.max_uses_per_customer != null && Number(coupon.max_uses_per_customer) > 0) {
        const custRed = await dbQueryOne<{ count: number }>(
          `SELECT COUNT(*) AS count FROM coupon_redemptions
           WHERE organization_id = ? AND coupon_id = ? AND customer_id = ? AND _deleted = 0`,
          [organizationId, coupon.id || coupon._local_id, customerId],
        );
        if (Number(custRed?.count || 0) >= Number(coupon.max_uses_per_customer)) {
          throw new AppError(409, 'Customer coupon limit reached', 'CUSTOMER_LIMIT_REACHED');
        }
      }

      const redemptionId = uuidv4();
      const record = await dbMutate({
        table: 'coupon_redemptions',
        operation: 'INSERT',
        data: {
          id: redemptionId,
          _local_id: redemptionId,
          organization_id: organizationId,
          coupon_id: coupon.id || coupon._local_id || couponId,
          customer_id: customerId,
          sale_id: saleId,
          discount_amount_paise: discountAmountPaise,
          redeemed_at: new Date().toISOString(),
        },
      });

      await dbExecute(
        'UPDATE coupons SET current_uses = COALESCE(current_uses, 0) + 1 WHERE id = ? OR _local_id = ?',
        [coupon.id || couponId, coupon._local_id || couponId],
      );

      return record;
    });
  }

  static async listCoupons(organizationId: string): Promise<Coupon[]> {
    return (await dbQuery<Coupon>(
      `SELECT c.*,
        (SELECT COUNT(*) FROM coupon_redemptions cr
         WHERE (cr.coupon_id = c.id OR cr.coupon_id = c._local_id) AND cr._deleted = 0) AS total_redemptions
       FROM coupons c
       WHERE c.organization_id = ? AND c._deleted = 0
       ORDER BY c.created_at DESC`,
      [organizationId],
    )) as Coupon[];
  }

  static async createCoupon(data: Partial<Coupon>): Promise<Coupon> {
    if (!data.organization_id) {
      throw new AppError(400, 'organization_id is required', 'ORG_REQUIRED');
    }
    const id = data.id || uuidv4();
    const created = await dbMutate({
      table: 'coupons',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: data.organization_id,
        code: (data.code || `PROMO${Date.now().toString().slice(-6)}`).toUpperCase(),
        campaign_name: data.campaign_name || '',
        promotion_id: data.promotion_id || null,
        coupon_type: data.coupon_type || 'PUBLIC',
        customer_id: data.customer_id || null,
        discount_type: data.discount_type || 'FLAT',
        discount_value: data.discount_value ?? 0,
        min_spend_paise: data.min_spend_paise ?? 0,
        max_discount_paise: data.max_discount_paise || null,
        max_uses: data.max_uses || null,
        max_uses_per_customer: data.max_uses_per_customer ?? 1,
        current_uses: 0,
        start_at: data.start_at || null,
        end_at: data.end_at || null,
        status: 'ACTIVE',
        is_active: data.is_active !== undefined ? (data.is_active ? 1 : 0) : 1,
        is_stackable: data.is_stackable !== undefined ? (data.is_stackable ? 1 : 0) : 1,
        eligible_stores: JSON.stringify(data.eligible_stores || []),
        eligible_products: JSON.stringify(data.eligible_products || []),
      },
    });
    return created as Coupon;
  }
}
