import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import { PriceBookService } from '../services/commercial/priceBookService';
import { PromotionEngine } from '../services/commercial/promotionEngine';
import { CouponEngine } from '../services/commercial/couponEngine';
import { CustomerGroupService } from '../services/commercial/customerGroupService';
import { LoyaltyEngine } from '../services/commercial/loyaltyEngine';
import { SupplierSchemeEngine } from '../services/commercial/supplierSchemeEngine';
import { POSSessionService } from '../services/posSession';
import { AppError } from '../lib/appError';

export const commercialRouter = Router();

const promoStatusSchema = z.object({
  status: z.enum(['DRAFT', 'ACTIVE', 'PAUSED', 'ARCHIVED', 'EXPIRED']),
});

const priceBookSchema = z.object({
  code: z.string().trim().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(1000).optional().nullable(),
  currency: z.string().max(8).optional(),
  priority: z.number().int().optional(),
  status: z.enum(['DRAFT', 'ACTIVE', 'INACTIVE', 'EXPIRED']).optional(),
  scope: z.enum(['ORGANIZATION', 'REGION', 'STORE', 'CUSTOMER_GROUP', 'CHANNEL']).optional(),
  is_default: z.union([z.boolean(), z.number().int()]).optional(),
  start_at: z.string().optional().nullable(),
  end_at: z.string().optional().nullable(),
  scopes: z.array(z.object({
    scope_type: z.enum(['ORGANIZATION', 'REGION', 'STORE', 'CUSTOMER_GROUP', 'CHANNEL']),
    scope_id: z.string().min(1),
  })).optional(),
});

const priceBookItemSchema = z.object({
  medicine_id: z.string().min(1),
  batch_id: z.string().optional().nullable(),
  unit_type: z.string().max(32).optional(),
  mrp_paise: z.number().int().nonnegative(),
  selling_price_paise: z.number().int().nonnegative(),
  min_price_paise: z.number().int().nonnegative().optional(),
  max_discount_pct: z.number().min(0).max(100).optional(),
  start_at: z.string().optional().nullable(),
  end_at: z.string().optional().nullable(),
  is_active: z.union([z.boolean(), z.number().int()]).optional(),
});

const promotionSchema = z.object({
  code: z.string().trim().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(1000).optional().nullable(),
  promotion_type: z.string().max(64).optional(),
  priority: z.number().int().optional(),
  stackability: z.enum(['EXCLUSIVE', 'STACKABLE', 'BEST_CUSTOMER_PRICE']).optional(),
  start_at: z.string().optional().nullable(),
  end_at: z.string().optional().nullable(),
  status: z.enum(['DRAFT', 'SCHEDULED', 'ACTIVE', 'PAUSED', 'EXPIRED', 'CANCELLED']).optional(),
  usage_limit: z.number().int().positive().optional().nullable(),
  per_customer_limit: z.number().int().positive().optional().nullable(),
  channel_scope: z.enum(['ALL', 'POS', 'ONLINE', 'MOBILE']).optional(),
  min_cart_value_paise: z.number().int().nonnegative().optional(),
  max_discount_paise: z.number().int().nonnegative().optional().nullable(),
  is_best_offer_eligible: z.union([z.boolean(), z.number().int()]).optional(),
  config_json: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  targets: z.array(z.object({
    target_type: z.string().min(1),
    target_id: z.string().min(1),
    is_excluded: z.union([z.boolean(), z.number().int()]).optional(),
  })).optional(),
  rewards: z.array(z.record(z.string(), z.unknown())).optional(),
});

const couponSchema = z.object({
  code: z.string().trim().min(1).max(64).optional(),
  campaign_name: z.string().max(200).optional(),
  promotion_id: z.string().optional().nullable(),
  coupon_type: z.enum(['PUBLIC', 'CUSTOMER_SPECIFIC', 'ONE_TIME', 'CAMPAIGN', 'PROMO_CODE']).optional(),
  customer_id: z.string().optional().nullable(),
  discount_type: z.enum(['PERCENTAGE', 'FLAT']).optional(),
  discount_value: z.number().nonnegative().optional(),
  min_spend_paise: z.number().int().nonnegative().optional(),
  max_discount_paise: z.number().int().nonnegative().optional().nullable(),
  max_uses: z.number().int().positive().optional().nullable(),
  max_uses_per_customer: z.number().int().positive().optional(),
  start_at: z.string().optional().nullable(),
  end_at: z.string().optional().nullable(),
  is_active: z.union([z.boolean(), z.number().int()]).optional(),
  is_stackable: z.union([z.boolean(), z.number().int()]).optional(),
  eligible_stores: z.array(z.string()).optional(),
  eligible_products: z.array(z.string()).optional(),
});

const customerGroupSchema = z.object({
  code: z.string().trim().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(1000).optional().nullable(),
  priority: z.number().int().optional(),
  default_price_book_id: z.string().optional().nullable(),
  discount_pct: z.number().min(0).max(100).optional(),
  is_active: z.union([z.boolean(), z.number().int()]).optional(),
});

const membershipSchema = z.object({
  customerId: z.string().min(1),
  membershipType: z.string().max(64).optional(),
  tier: z.string().max(64).optional(),
  loyaltyMultiplier: z.number().positive().optional(),
  membershipNumber: z.string().max(64).optional(),
  startAt: z.string().optional(),
  endAt: z.string().optional(),
});

const supplierSchemeSchema = z.object({
  supplier_id: z.string().optional().nullable(),
  name: z.string().trim().min(1).max(200),
  scheme_type: z.string().max(64).optional(),
  medicine_id: z.string().optional().nullable(),
  category_id: z.string().optional().nullable(),
  manufacturer: z.string().max(200).optional().nullable(),
  min_quantity: z.number().int().positive().optional(),
  free_quantity: z.number().int().nonnegative().optional(),
  discount_pct: z.number().min(0).max(100).optional(),
  flat_discount_paise: z.number().int().nonnegative().optional(),
  priority: z.number().int().optional(),
  start_at: z.string().optional().nullable(),
  end_at: z.string().optional().nullable(),
});

// ── 1. PRICE BOOKS ───────────────────────────────────────────────────────────
commercialRouter.get('/price-books', requireAuth, async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
      requestedStoreId: (req.headers['x-store-id'] as string) || null,
    });
    const priceBooks = await PriceBookService.listPriceBooks(session.organizationId);
    res.json({ data: priceBooks });
  } catch (err) {
    next(err);
  }
});

commercialRouter.post('/price-books', requireAuth, requireRole('OWNER', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
      requestedStoreId: req.body.store_id || null,
    });
    const parsed = priceBookSchema.parse(req.body);
    const pb = await PriceBookService.createPriceBook({
      ...parsed,
      scopes: parsed.scopes?.map((s) => ({
        id: '',
        organization_id: session.organizationId,
        price_book_id: '',
        scope_type: s.scope_type,
        scope_id: s.scope_id,
      })),
      organization_id: session.organizationId,
      created_by: session.userId,
    });
    res.status(201).json({ data: pb });
  } catch (err) {
    next(err);
  }
});

commercialRouter.post('/price-books/:id/items', requireAuth, requireRole('OWNER', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
    });
    const parsed = priceBookItemSchema.parse(req.body);
    const item = await PriceBookService.setPriceBookItem({
      ...parsed,
      price_book_id: req.params.id,
      organization_id: session.organizationId,
    });
    res.status(201).json({ data: item });
  } catch (err) {
    next(err);
  }
});

// ── 2. PROMOTIONS ────────────────────────────────────────────────────────────
commercialRouter.get('/promotions', requireAuth, async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
      requestedStoreId: (req.headers['x-store-id'] as string) || null,
    });
    const promos = await PromotionEngine.listPromotions(session.organizationId);
    res.json({ data: promos });
  } catch (err) {
    next(err);
  }
});

commercialRouter.post('/promotions', requireAuth, requireRole('OWNER', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
    });
    const parsed = promotionSchema.parse(req.body);
    const promo = await PromotionEngine.createPromotion({
      ...parsed,
      promotion_type: parsed.promotion_type as any,
      config_json: parsed.config_json as any,
      targets: parsed.targets?.map((t) => ({
        id: '',
        organization_id: session.organizationId,
        promotion_id: '',
        target_type: t.target_type as any,
        target_id: t.target_id,
        is_excluded: t.is_excluded ?? 0,
      })),
      organization_id: session.organizationId,
    });
    res.status(201).json({ data: promo });
  } catch (err) {
    next(err);
  }
});

commercialRouter.patch('/promotions/:id/status', requireAuth, requireRole('OWNER', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const parsed = promoStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, 'Invalid promotion status', 'INVALID_STATUS');
    }
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
    });
    await PromotionEngine.updateStatus(session.organizationId, req.params.id, parsed.data.status);
    res.json({ success: true, status: parsed.data.status });
  } catch (err) {
    next(err);
  }
});

// ── 3. COUPONS ───────────────────────────────────────────────────────────────
commercialRouter.get('/coupons', requireAuth, async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
    });
    const coupons = await CouponEngine.listCoupons(session.organizationId);
    res.json({ data: coupons });
  } catch (err) {
    next(err);
  }
});

commercialRouter.post('/coupons', requireAuth, requireRole('OWNER', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
    });
    const parsed = couponSchema.parse(req.body);
    const coupon = await CouponEngine.createCoupon({
      ...parsed,
      organization_id: session.organizationId,
    });
    res.status(201).json({ data: coupon });
  } catch (err) {
    next(err);
  }
});

commercialRouter.post('/coupons/validate', requireAuth, async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
      requestedStoreId: req.body.store_id || null,
    });
    const { code, cart_subtotal_paise, customer_id, medicine_ids, is_offline } = req.body;

    const validation = await CouponEngine.validateCoupon({
      organizationId: session.organizationId,
      storeId: session.storeId,
      customerId: customer_id || null,
      code,
      cartSubtotalPaise: Number(cart_subtotal_paise || 0),
      eligibleMedicineIds: medicine_ids || [],
      isOffline: Boolean(is_offline),
    });

    res.json({ data: validation });
  } catch (err) {
    next(err);
  }
});

// ── 4. CUSTOMER GROUPS & MEMBERSHIPS ─────────────────────────────────────────
commercialRouter.get('/customer-groups', requireAuth, async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
    });
    const groups = await CustomerGroupService.listGroups(session.organizationId);
    res.json({ data: groups });
  } catch (err) {
    next(err);
  }
});

commercialRouter.post('/customer-groups', requireAuth, requireRole('OWNER', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
    });
    const parsed = customerGroupSchema.parse(req.body);
    const group = await CustomerGroupService.createGroup({
      ...parsed,
      organization_id: session.organizationId,
    });
    res.status(201).json({ data: group });
  } catch (err) {
    next(err);
  }
});

const assignCustomerGroupSchema = z.object({
  customer_group_id: z.string().min(1),
  customer_id: z.string().min(1),
  start_at: z.string().optional().nullable(),
  end_at: z.string().optional().nullable(),
});

const loyaltyAdjustSchema = z.object({
  customer_id: z.string().min(1),
  credits: z.number().finite().refine((n) => n !== 0, { message: 'credits adjustment cannot be zero' }),
  notes: z.string().max(1000).optional(),
});

commercialRouter.post('/customer-groups/assign', requireAuth, requireRole('CASHIER', 'PHARMACIST', 'OWNER', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
    });
    const { customer_group_id, customer_id, start_at, end_at } = assignCustomerGroupSchema.parse(req.body);
    const member = await CustomerGroupService.assignCustomer({
      organizationId: session.organizationId,
      customerGroupId: customer_group_id,
      customerId: customer_id,
      startAt: start_at ?? undefined,
      endAt: end_at ?? undefined,
      assignedBy: session.userId,
    });
    res.status(201).json({ data: member });
  } catch (err) {
    next(err);
  }
});

commercialRouter.post('/memberships', requireAuth, requireRole('CASHIER', 'PHARMACIST', 'OWNER', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
    });
    const parsed = membershipSchema.parse(req.body);
    const membership = await CustomerGroupService.setMembership({
      ...parsed,
      organizationId: session.organizationId,
    });
    res.status(201).json({ data: membership });
  } catch (err) {
    next(err);
  }
});

// ── 5. LOYALTY PROGRAM & LEDGER ──────────────────────────────────────────────
commercialRouter.get('/loyalty/program', requireAuth, async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
    });
    const program = await LoyaltyEngine.getOrCreateProgram(session.organizationId);
    res.json({ data: program });
  } catch (err) {
    next(err);
  }
});

commercialRouter.get('/loyalty/account/:customerId', requireAuth, async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
    });
    const history = await LoyaltyEngine.getCustomerHistory(session.organizationId, req.params.customerId);
    res.json({ data: history });
  } catch (err) {
    next(err);
  }
});

commercialRouter.post('/loyalty/adjust', requireAuth, requireRole('OWNER', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
    });
    const { customer_id, credits, notes } = loyaltyAdjustSchema.parse(req.body);
    const tx = await LoyaltyEngine.recordTransaction({
      organizationId: session.organizationId,
      customerId: customer_id,
      transactionType: 'ADJUSTMENT',
      credits,
      notes: notes || `Manual balance adjustment by ${session.userId}`,
    });
    res.status(201).json({ data: tx });
  } catch (err) {
    next(err);
  }
});

// ── 6. SUPPLIER SCHEMES ──────────────────────────────────────────────────────
commercialRouter.get('/supplier-schemes', requireAuth, async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
    });
    const schemes = await SupplierSchemeEngine.listSchemes(session.organizationId);
    res.json({ data: schemes });
  } catch (err) {
    next(err);
  }
});

commercialRouter.post('/supplier-schemes', requireAuth, requireRole('OWNER', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const session = await POSSessionService.resolveSession({
      userId: req.user!.id,
      clinicId: req.user!.clinic_id,
    });
    const parsed = supplierSchemeSchema.parse(req.body);
    const scheme = await SupplierSchemeEngine.createScheme({
      ...parsed,
      scheme_type: parsed.scheme_type as any,
      organization_id: session.organizationId,
    });
    res.status(201).json({ data: scheme });
  } catch (err) {
    next(err);
  }
});
