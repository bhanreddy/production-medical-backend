import { v4 as uuidv4 } from 'uuid';
import { AppError } from '../../lib/appError';
import { dbExecute, dbMutate, dbQuery, dbQueryOne, withDbTransaction } from '../../lib/repo';
import { Money } from '../../lib/money';
import {
  Promotion,
  PromotionConfig,
  PromotionTarget,
} from '../../domain/commercialTypes';

export interface EvaluatePromotionsContext {
  organizationId: string;
  storeId?: string | null;
  regionId?: string | null;
  customerId?: string | null;
  customerGroupId?: string | null;
  cartLines: Array<{
    medicineId: string;
    medicineName: string;
    category?: string;
    brandName?: string;
    manufacturer?: string;
    quantity: number;
    unitPricePaise: number;
    mrpPaise: number;
    basePricePaise: number;
    unitType: string;
    conversionFactor: number;
  }>;
  asOfDate?: Date;
  isOffline?: boolean;
}

export interface EvaluatedPromotionOutcome {
  promotionId: string;
  promotionCode: string;
  promotionName: string;
  promotionType: string;
  stackability: string;
  priority: number;
  totalDiscountPaise: number;
  lineDiscounts: Map<string, number>;
  freeItems: Array<{ medicineId: string; quantity: number; includedInCart?: boolean }>;
  isApplicable: boolean;
  rejectionReason?: string;
}

function matchesTargetRule(line: any, target: any): boolean {
  if (target.target_type === 'PRODUCT') return target.target_id === line.medicineId;
  if (target.target_type === 'CATEGORY') return Boolean(line.category && target.target_id === line.category);
  if (target.target_type === 'BRAND') return Boolean(line.brandName && target.target_id === line.brandName);
  if (target.target_type === 'MANUFACTURER') {
    return Boolean(line.manufacturer && target.target_id === line.manufacturer);
  }
  return false;
}

export class PromotionEngine {
  static async evaluateCartPromotions(context: EvaluatePromotionsContext): Promise<{
    appliedPromotions: Array<{ id: string; code: string; name: string; discountPaise: number; freeQty: number }>;
    rejectedPromotions: Array<{ id: string; code: string; name: string; reason: string }>;
    lineDiscounts: Map<
      string,
      { discountPaise: number; promoId: string; promoCode: string; promoName: string; freeQty: number; extraFreeQty: number }
    >;
    totalPromoDiscountPaise: number;
    freeItems: Array<{ medicineId: string; quantity: number }>;
  }> {
    const {
      organizationId,
      storeId,
      regionId,
      customerId,
      customerGroupId,
      cartLines,
      asOfDate = new Date(),
      isOffline = false,
    } = context;

    const lineDiscounts = new Map<
      string,
      { discountPaise: number; promoId: string; promoCode: string; promoName: string; freeQty: number; extraFreeQty: number }
    >();
    const appliedPromotions: Array<{ id: string; code: string; name: string; discountPaise: number; freeQty: number }> = [];
    const rejectedPromotions: Array<{ id: string; code: string; name: string; reason: string }> = [];
    const freeItems: Array<{ medicineId: string; quantity: number }> = [];

    if (!cartLines || cartLines.length === 0) {
      return {
        appliedPromotions: [],
        rejectedPromotions: [],
        lineDiscounts,
        totalPromoDiscountPaise: 0,
        freeItems: [],
      };
    }

    const nowIso = asOfDate.toISOString();

    const activePromos = await dbQuery<any>(
      `SELECT * FROM promotions
       WHERE organization_id = ?
         AND status = 'ACTIVE' AND _deleted = 0
         AND (start_at IS NULL OR start_at <= ?)
         AND (end_at IS NULL OR end_at >= ?)
       ORDER BY priority DESC, created_at ASC`,
      [organizationId, nowIso, nowIso],
    );

    if (activePromos.length === 0) {
      return {
        appliedPromotions: [],
        rejectedPromotions: [],
        lineDiscounts,
        totalPromoDiscountPaise: 0,
        freeItems: [],
      };
    }

    const totalCartValuePaise = cartLines.reduce((acc, l) => acc + l.basePricePaise * l.quantity, 0);
    const qualifiedOutcomes: EvaluatedPromotionOutcome[] = [];

    for (const pRow of activePromos) {
      const pId = pRow.id || pRow._local_id;
      const config: PromotionConfig =
        typeof pRow.config_json === 'string' ? JSON.parse(pRow.config_json || '{}') : pRow.config_json || {};

      if (isOffline && config.offline_allowed === false) {
        rejectedPromotions.push({ id: pId, code: pRow.code, name: pRow.name, reason: 'Requires online validation' });
        continue;
      }

      if (pRow.usage_limit != null && Number(pRow.current_uses || 0) >= Number(pRow.usage_limit)) {
        rejectedPromotions.push({ id: pId, code: pRow.code, name: pRow.name, reason: 'Global usage limit reached' });
        continue;
      }

      if (customerId && pRow.per_customer_limit != null && Number(pRow.per_customer_limit) > 0) {
        const custAppsRow = await dbQueryOne<{ count: number }>(
          `SELECT COUNT(*) AS count
           FROM promotion_applications pa
           JOIN sales s ON (s.id = pa.sale_id OR s._local_id = pa.sale_id)
           WHERE pa.organization_id = ?
             AND (pa.promotion_id = ? OR pa.promotion_id = ?)
             AND s.customer_id = ?
             AND pa._deleted = 0`,
          [organizationId, pId, pId, customerId],
        );

        if (Number(custAppsRow?.count || 0) >= Number(pRow.per_customer_limit)) {
          rejectedPromotions.push({ id: pId, code: pRow.code, name: pRow.name, reason: 'Per-customer limit reached' });
          continue;
        }
      }

      if (pRow.min_cart_value_paise > 0 && totalCartValuePaise < pRow.min_cart_value_paise) {
        rejectedPromotions.push({ id: pId, code: pRow.code, name: pRow.name, reason: 'Minimum cart value not met' });
        continue;
      }

      const targets = await dbQuery<any>(
        'SELECT * FROM promotion_targets WHERE (promotion_id = ? OR promotion_id = ?) AND _deleted = 0',
        [pId, pId],
      );

      // Enforce store, region, and customer-group targeting rules
      const storeTargets = targets.filter((t) => t.target_type === 'STORE' && !(t.is_excluded === 1 || t.is_excluded === true));
      const excludedStores = targets.filter((t) => t.target_type === 'STORE' && (t.is_excluded === 1 || t.is_excluded === true));
      if (storeId && excludedStores.some((t) => t.target_id === storeId)) {
        rejectedPromotions.push({ id: pId, code: pRow.code, name: pRow.name, reason: 'Store excluded from promotion' });
        continue;
      }
      if (storeTargets.length > 0 && (!storeId || !storeTargets.some((t) => t.target_id === storeId))) {
        rejectedPromotions.push({ id: pId, code: pRow.code, name: pRow.name, reason: 'Ineligible store location' });
        continue;
      }

      const regionTargets = targets.filter((t) => t.target_type === 'REGION' && !(t.is_excluded === 1 || t.is_excluded === true));
      const excludedRegions = targets.filter((t) => t.target_type === 'REGION' && (t.is_excluded === 1 || t.is_excluded === true));
      if (regionId && excludedRegions.some((t) => t.target_id === regionId)) {
        rejectedPromotions.push({ id: pId, code: pRow.code, name: pRow.name, reason: 'Region excluded from promotion' });
        continue;
      }
      if (regionTargets.length > 0 && (!regionId || !regionTargets.some((t) => t.target_id === regionId))) {
        rejectedPromotions.push({ id: pId, code: pRow.code, name: pRow.name, reason: 'Ineligible region' });
        continue;
      }

      const groupTargets = targets.filter((t) => t.target_type === 'CUSTOMER_GROUP' && !(t.is_excluded === 1 || t.is_excluded === true));
      const excludedGroups = targets.filter((t) => t.target_type === 'CUSTOMER_GROUP' && (t.is_excluded === 1 || t.is_excluded === true));
      if (customerGroupId && excludedGroups.some((t) => t.target_id === customerGroupId)) {
        rejectedPromotions.push({ id: pId, code: pRow.code, name: pRow.name, reason: 'Customer group excluded from promotion' });
        continue;
      }
      if (groupTargets.length > 0 && (!customerGroupId || !groupTargets.some((t) => t.target_id === customerGroupId))) {
        rejectedPromotions.push({ id: pId, code: pRow.code, name: pRow.name, reason: 'Ineligible customer group' });
        continue;
      }

      const outcome = await this.evaluateSinglePromotion({
        promotion: pRow,
        config,
        targets,
        cartLines,
        organizationId,
        storeId,
      });

      if (outcome.isApplicable && (outcome.totalDiscountPaise > 0 || outcome.freeItems.length > 0)) {
        if (pRow.max_discount_paise != null && outcome.totalDiscountPaise > Number(pRow.max_discount_paise)) {
          outcome.totalDiscountPaise = Number(pRow.max_discount_paise);
        }
        qualifiedOutcomes.push(outcome);
      } else if (outcome.rejectionReason) {
        rejectedPromotions.push({ id: pId, code: pRow.code, name: pRow.name, reason: outcome.rejectionReason });
      }
    }

    if (qualifiedOutcomes.length === 0) {
      return {
        appliedPromotions: [],
        rejectedPromotions,
        lineDiscounts,
        totalPromoDiscountPaise: 0,
        freeItems: [],
      };
    }

    const exclusivePromo = qualifiedOutcomes.find((o) => o.stackability === 'EXCLUSIVE');
    let selectedOutcomes: EvaluatedPromotionOutcome[] = [];

    if (exclusivePromo) {
      const stackableSum = qualifiedOutcomes
        .filter((o) => o.stackability !== 'EXCLUSIVE')
        .reduce((sum, o) => sum + o.totalDiscountPaise, 0);

      selectedOutcomes =
        exclusivePromo.totalDiscountPaise >= stackableSum
          ? [exclusivePromo]
          : qualifiedOutcomes.filter((o) => o.stackability !== 'EXCLUSIVE');
    } else {
      selectedOutcomes = qualifiedOutcomes;
    }

    let totalPromoDiscountPaise = 0;

    for (const outcome of selectedOutcomes) {
      let appliedFreeQty = 0;
      for (const [medId, discPaise] of outcome.lineDiscounts.entries()) {
        const matchedFree = outcome.freeItems.find((f) => f.medicineId === medId);
        const freeQty = matchedFree?.quantity || 0;
        const extraFreeQty = matchedFree && !matchedFree.includedInCart ? freeQty : 0;
        appliedFreeQty += freeQty;

        const existing = lineDiscounts.get(medId);
        if (existing) {
          lineDiscounts.set(medId, {
            discountPaise: existing.discountPaise + discPaise,
            promoId: outcome.promotionId,
            promoCode: outcome.promotionCode,
            promoName: outcome.promotionName,
            freeQty: existing.freeQty + freeQty,
            extraFreeQty: existing.extraFreeQty + extraFreeQty,
          });
        } else {
          lineDiscounts.set(medId, {
            discountPaise: discPaise,
            promoId: outcome.promotionId,
            promoCode: outcome.promotionCode,
            promoName: outcome.promotionName,
            freeQty,
            extraFreeQty,
          });
        }
      }

      totalPromoDiscountPaise += outcome.totalDiscountPaise;
      appliedPromotions.push({
        id: outcome.promotionId,
        code: outcome.promotionCode,
        name: outcome.promotionName,
        discountPaise: outcome.totalDiscountPaise,
        freeQty: appliedFreeQty,
      });

      freeItems.push(...outcome.freeItems.map(({ medicineId, quantity }) => ({ medicineId, quantity })));
    }

    return {
      appliedPromotions,
      rejectedPromotions,
      lineDiscounts,
      totalPromoDiscountPaise,
      freeItems,
    };
  }

  private static async getSellableStock(organizationId: string, medicineId: string, storeId?: string | null): Promise<number> {
    const row = await dbQueryOne<{ total_stock: number }>(
      `SELECT COALESCE(SUM(
                CASE
                  WHEN ip.id IS NOT NULL THEN GREATEST(0, LEAST(mb.quantity_remaining, ip.quantity_available))
                  ELSE mb.quantity_remaining
                END
              ), 0) AS total_stock
       FROM medicine_batches mb
       LEFT JOIN inventory_positions ip
         ON ip.batch_id = mb.id AND ip.organization_id = ? AND ip.location_type = 'STORE' AND ip.store_id = ? AND ip._deleted = 0
       WHERE mb.medicine_id = ?
         AND (mb.organization_id = ? OR (mb.organization_id IS NULL AND mb.clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0)))
         AND (mb.store_id = ? OR mb.store_id IS NULL)
         AND mb.quantity_remaining > 0
         AND (mb.is_disposed = 0 OR mb.is_disposed IS NULL)
         AND mb._deleted = 0`,
      [organizationId, storeId || null, medicineId, organizationId, organizationId, storeId || null],
    );
    return Number(row?.total_stock || 0);
  }

  private static async evaluateSinglePromotion(params: {
    promotion: any;
    config: PromotionConfig;
    targets: any[];
    cartLines: any[];
    organizationId: string;
    storeId?: string | null;
  }): Promise<EvaluatedPromotionOutcome> {
    const { promotion, config, targets, cartLines, organizationId, storeId } = params;
    const pId = promotion.id || promotion._local_id;
    const pType = promotion.promotion_type;

    const lineDiscounts = new Map<string, number>();
    const freeItems: Array<{ medicineId: string; quantity: number; includedInCart?: boolean }> = [];
    let totalDiscountPaise = 0;

    // Separate item-level include vs exclude rules (ignoring STORE, REGION, CUSTOMER_GROUP targets handled earlier)
    const itemTargets = targets.filter((t) => !['STORE', 'REGION', 'CUSTOMER_GROUP'].includes(t.target_type));
    const includeTargets = itemTargets.filter((t) => !(t.is_excluded === 1 || t.is_excluded === true));
    const excludeTargets = itemTargets.filter((t) => t.is_excluded === 1 || t.is_excluded === true);

    const matchingLines = cartLines.filter((line) => {
      if (excludeTargets.some((t) => matchesTargetRule(line, t))) {
        return false;
      }
      if (includeTargets.length === 0) return true;
      return includeTargets.some((t) => matchesTargetRule(line, t));
    });

    if (matchingLines.length === 0) {
      return {
        promotionId: pId,
        promotionCode: promotion.code,
        promotionName: promotion.name,
        promotionType: pType,
        stackability: promotion.stackability || 'STACKABLE',
        priority: promotion.priority ?? 10,
        totalDiscountPaise: 0,
        lineDiscounts,
        freeItems,
        isApplicable: false,
        rejectionReason: 'No eligible target products in cart',
      };
    }

    if (
      pType === 'PERCENTAGE_DISCOUNT' ||
      pType === 'CATEGORY_DISCOUNT' ||
      pType === 'BRAND_DISCOUNT' ||
      pType === 'MANUFACTURER_DISCOUNT'
    ) {
      const pct = Number(config.percentage_discount || 0);
      if (pct > 0) {
        for (const line of matchingLines) {
          const lineBaseTotalPaise = line.basePricePaise * line.quantity;
          const discPaise = Math.round((lineBaseTotalPaise * pct) / 100);
          lineDiscounts.set(line.medicineId, (lineDiscounts.get(line.medicineId) || 0) + discPaise);
          totalDiscountPaise += discPaise;
        }
      }
    } else if (pType === 'FLAT_DISCOUNT') {
      const flatPaise = Number(config.flat_discount_paise || 0);
      const eligibleTotalPaise = matchingLines.reduce((sum, l) => sum + l.basePricePaise * l.quantity, 0);

      if (flatPaise > 0 && eligibleTotalPaise >= flatPaise) {
        totalDiscountPaise = flatPaise;
        let allocatedSoFar = 0;
        for (let i = 0; i < matchingLines.length; i++) {
          const line = matchingLines[i];
          const lineVal = line.basePricePaise * line.quantity;
          const propDisc =
            i === matchingLines.length - 1
              ? Math.max(0, flatPaise - allocatedSoFar)
              : Math.round((flatPaise * lineVal) / eligibleTotalPaise);
          allocatedSoFar += propDisc;
          lineDiscounts.set(line.medicineId, (lineDiscounts.get(line.medicineId) || 0) + propDisc);
        }
      }
    } else if (pType === 'FIXED_PRICE') {
      const fixedPaise = Number(config.fixed_price_paise || 0);
      if (fixedPaise > 0) {
        for (const line of matchingLines) {
          if (line.basePricePaise > fixedPaise) {
            const discPaise = (line.basePricePaise - fixedPaise) * line.quantity;
            lineDiscounts.set(line.medicineId, (lineDiscounts.get(line.medicineId) || 0) + discPaise);
            totalDiscountPaise += discPaise;
          }
        }
      }
    } else if (pType === 'BUY_X_GET_Y') {
      const buyQty = Math.max(1, Number(config.buy_qty || 2));
      const getFreeQty = Math.max(1, Number(config.get_free_qty || 1));
      const rewardMedId = config.reward_medicine_id || null;

      for (const line of matchingLines) {
        if (!rewardMedId || rewardMedId === line.medicineId) {
          // Same-product BXGY: free units are part of the set in cart (buyQty + getFreeQty)
          const setSize = buyQty + getFreeQty;
          if (line.quantity >= setSize) {
            const fullSets = Math.floor(line.quantity / setSize);
            const freeUnits = fullSets * getFreeQty;
            if (freeUnits > 0) {
              const totalAvailable = await this.getSellableStock(organizationId, line.medicineId, storeId);
              if (totalAvailable >= line.quantity) {
                const discPaise = freeUnits * line.basePricePaise;
                lineDiscounts.set(line.medicineId, discPaise);
                totalDiscountPaise += discPaise;
                freeItems.push({ medicineId: line.medicineId, quantity: freeUnits, includedInCart: true });
              }
            }
          }
        } else {
          if (line.quantity >= buyQty) {
            const sets = Math.floor(line.quantity / buyQty);
            const rewardQty = sets * getFreeQty;
            const rewardStock = await this.getSellableStock(organizationId, rewardMedId, storeId);
            if (rewardStock >= rewardQty) {
              freeItems.push({ medicineId: rewardMedId, quantity: rewardQty, includedInCart: false });
            }
          }
        }
      }
    } else if (pType === 'QUANTITY_SLAB') {
      const slabs = Array.isArray(config.slabs) ? [...config.slabs] : [];
      slabs.sort((a, b) => b.min_qty - a.min_qty);

      for (const line of matchingLines) {
        const matchedSlab = slabs.find((s) => line.quantity >= s.min_qty && (!s.max_qty || line.quantity <= s.max_qty));
        if (matchedSlab) {
          if (matchedSlab.price_paise && matchedSlab.price_paise < line.basePricePaise) {
            const discPaise = (line.basePricePaise - matchedSlab.price_paise) * line.quantity;
            lineDiscounts.set(line.medicineId, discPaise);
            totalDiscountPaise += discPaise;
          } else if (matchedSlab.discount_pct && matchedSlab.discount_pct > 0) {
            const discPaise = Math.round((line.basePricePaise * line.quantity * matchedSlab.discount_pct) / 100);
            lineDiscounts.set(line.medicineId, discPaise);
            totalDiscountPaise += discPaise;
          }
        }
      }
    } else if (pType === 'BUNDLE') {
      const bundleItems = Array.isArray(config.bundle_items) ? config.bundle_items : [];
      const bundlePricePaise = Number(config.bundle_price_paise || 0);

      let bundleCount = Infinity;
      for (const bItem of bundleItems) {
        const cartLine = cartLines.find((l) => l.medicineId === bItem.medicine_id);
        if (!cartLine || cartLine.quantity < bItem.quantity) {
          bundleCount = 0;
          break;
        }
        bundleCount = Math.min(bundleCount, Math.floor(cartLine.quantity / bItem.quantity));
      }

      if (bundleCount > 0 && bundleCount !== Infinity) {
        const regularBundleTotalPaise = bundleItems.reduce((acc, bItem) => {
          const cartLine = cartLines.find((l) => l.medicineId === bItem.medicine_id);
          return acc + (cartLine?.basePricePaise || 0) * bItem.quantity;
        }, 0);

        if (regularBundleTotalPaise > bundlePricePaise) {
          const bundleSavings = (regularBundleTotalPaise - bundlePricePaise) * bundleCount;
          totalDiscountPaise = bundleSavings;

          for (const bItem of bundleItems) {
            const cartLine = cartLines.find((l) => l.medicineId === bItem.medicine_id)!;
            const lineVal = cartLine.basePricePaise * bItem.quantity * bundleCount;
            const propDisc = Math.round((bundleSavings * lineVal) / (regularBundleTotalPaise * bundleCount));
            lineDiscounts.set(bItem.medicine_id, propDisc);
          }
        }
      }
    } else if (pType === 'CART_THRESHOLD_DISCOUNT') {
      const thresholdPaise = Number(config.threshold_amount_paise || 0);
      const totalEligible = matchingLines.reduce((sum, l) => sum + l.basePricePaise * l.quantity, 0);

      if (totalEligible >= thresholdPaise && totalEligible > 0) {
        let discPaise = 0;
        if (config.threshold_discount_type === 'PERCENTAGE') {
          discPaise = Math.round((totalEligible * Number(config.threshold_discount_value || 0)) / 100);
        } else {
          discPaise = Math.min(totalEligible, Money.toPaise(Number(config.threshold_discount_value || 0)));
        }

        totalDiscountPaise = discPaise;
        for (const line of matchingLines) {
          const lineVal = line.basePricePaise * line.quantity;
          const propDisc = Math.round((discPaise * lineVal) / totalEligible);
          lineDiscounts.set(line.medicineId, propDisc);
        }
      }
    }

    return {
      promotionId: pId,
      promotionCode: promotion.code,
      promotionName: promotion.name,
      promotionType: pType,
      stackability: promotion.stackability || 'STACKABLE',
      priority: promotion.priority ?? 10,
      totalDiscountPaise,
      lineDiscounts,
      freeItems,
      isApplicable: totalDiscountPaise > 0 || freeItems.length > 0,
    };
  }

  static async recordApplications(params: {
    organizationId: string;
    storeId?: string | null;
    saleId: string;
    applications: Array<{ id: string; code: string; name: string; discountPaise: number; freeQty: number }>;
  }) {
    const { organizationId, storeId, saleId, applications } = params;
    await withDbTransaction(async () => {
      for (const app of applications) {
        const promo = await dbQueryOne<any>(
          'SELECT id, usage_limit, current_uses FROM promotions WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0 LIMIT 1 FOR UPDATE',
          [app.id, app.id, organizationId],
        );
        if (!promo) continue;
        if (promo.usage_limit != null && Number(promo.current_uses || 0) >= Number(promo.usage_limit)) {
          throw new AppError(409, `Promotion '${app.code}' usage limit reached`, 'PROMO_USAGE_LIMIT_REACHED');
        }

        const appId = uuidv4();
        await dbMutate({
          table: 'promotion_applications',
          operation: 'INSERT',
          data: {
            id: appId,
            _local_id: appId,
            organization_id: organizationId,
            store_id: storeId || null,
            sale_id: saleId,
            promotion_id: promo.id || app.id,
            promotion_code: app.code,
            promotion_name: app.name,
            discount_amount_paise: app.discountPaise,
            free_quantity: app.freeQty,
          },
        });

        await dbExecute(
          'UPDATE promotions SET current_uses = COALESCE(current_uses, 0) + 1 WHERE id = ? OR _local_id = ?',
          [promo.id || app.id, app.id],
        );
      }
    });
  }

  static async updateStatus(organizationId: string, promotionId: string, status: string) {
    const allowed = new Set(['DRAFT', 'ACTIVE', 'PAUSED', 'ARCHIVED', 'EXPIRED']);
    if (!allowed.has(status)) {
      throw new AppError(400, 'Invalid promotion status', 'INVALID_STATUS');
    }
    const promo = await dbQueryOne<any>(
      'SELECT id, _local_id FROM promotions WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0 LIMIT 1',
      [promotionId, promotionId, organizationId],
    );
    if (!promo) {
      throw new AppError(404, 'Promotion not found', 'PROMOTION_NOT_FOUND');
    }
    return await dbMutate({
      table: 'promotions',
      operation: 'UPDATE',
      whereScope: { organization_id: organizationId },
      data: {
        id: promo.id,
        _local_id: promo._local_id || promo.id,
        status,
      },
    });
  }

  static async listPromotions(organizationId: string): Promise<Promotion[]> {
    return (await dbQuery<Promotion>(
      `SELECT p.*,
        (SELECT COUNT(*) FROM promotion_applications pa
         WHERE (pa.promotion_id = p.id OR pa.promotion_id = p._local_id) AND pa._deleted = 0) AS total_applications
       FROM promotions p
       WHERE p.organization_id = ? AND p._deleted = 0
       ORDER BY p.priority DESC, p.created_at DESC`,
      [organizationId],
    )) as Promotion[];
  }

  static async createPromotion(data: Partial<Promotion> & { targets?: PromotionTarget[]; rewards?: any[] }): Promise<Promotion> {
    if (!data.organization_id) {
      throw new AppError(400, 'organization_id is required', 'ORG_REQUIRED');
    }
    const id = data.id || uuidv4();
    const created = await dbMutate({
      table: 'promotions',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: data.organization_id,
        code: (data.code || `PROMO_${Date.now()}`).toUpperCase(),
        name: data.name,
        description: data.description || '',
        promotion_type: data.promotion_type || 'PERCENTAGE_DISCOUNT',
        priority: data.priority ?? 10,
        stackability: data.stackability || 'STACKABLE',
        start_at: data.start_at || null,
        end_at: data.end_at || null,
        status: data.status || 'ACTIVE',
        usage_limit: data.usage_limit || null,
        per_customer_limit: data.per_customer_limit || null,
        current_uses: 0,
        channel_scope: data.channel_scope || 'ALL',
        min_cart_value_paise: data.min_cart_value_paise ?? 0,
        max_discount_paise: data.max_discount_paise || null,
        is_best_offer_eligible: data.is_best_offer_eligible !== undefined ? (data.is_best_offer_eligible ? 1 : 0) : 1,
        rule_version: 1,
        config_json: typeof data.config_json === 'object' ? JSON.stringify(data.config_json) : data.config_json || '{}',
      },
    });

    if (Array.isArray(data.targets) && data.targets.length > 0) {
      for (const t of data.targets) {
        const tId = uuidv4();
        await dbMutate({
          table: 'promotion_targets',
          operation: 'INSERT',
          data: {
            id: tId,
            _local_id: tId,
            organization_id: data.organization_id,
            promotion_id: id,
            target_type: t.target_type,
            target_id: t.target_id,
            is_excluded: t.is_excluded ? 1 : 0,
          },
        });
      }
    }

    return created as Promotion;
  }
}
