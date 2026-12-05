// purchaseOrderService.ts — Enterprise Purchase Order, Versioning & Supplier Confirmation Engine
import { dbExecute, dbMutate, dbQuery, dbQueryOne, isPostgresActive, withDbTransaction } from '../../lib/repo';
import { Money } from '../../lib/money';
import { v4 as uuidv4 } from 'uuid';
import {
  PurchaseOrder,
  PurchaseOrderItem,
  PurchaseOrderStatus,
} from '../../domain/procurementTypes';
import { DocumentNumberingService } from '../documentNumbering';
import { ProcurementPolicyService } from './procurementPolicyService';
import { SupplierSchemeEngine } from '../commercial/supplierSchemeEngine';
import { businessDate } from '../../lib/businessDate';
import { AppError } from '../../lib/appError';

export interface CreatePurchaseOrderParams {
  organizationId: string;
  regionId?: string | null;
  storeId?: string | null;
  warehouseId?: string | null;
  supplierId: string;
  expectedDeliveryDate?: string | null;
  paymentTerms?: string;
  deliveryLocationType?: 'STORE' | 'WAREHOUSE';
  deliveryLocationId?: string | null;
  notes?: string | null;
  termsAndConditions?: string | null;
  idempotencyKey?: string | null;
  createdBy: string;
  items: Array<{
    medicineId: string;
    purchaseUnit?: string;
    conversionFactor?: number;
    orderedQuantity: number;
    purchaseRatePaise: number;
    mrpExpectedPaise?: number;
    discountPct?: number;
    gstRate?: number;
    supplierSchemeId?: string | null;
    expectedExpiryThresholdDays?: number;
    requiredByDate?: string | null;
    notes?: string | null;
    requisitionItemId?: string | null;
    requisitionId?: string | null;
  }>;
}

export class PurchaseOrderService {
  /**
   * Create a new Purchase Order
   */
  static async createPurchaseOrder(params: CreatePurchaseOrderParams): Promise<PurchaseOrder> {
    const {
      organizationId,
      regionId = null,
      storeId = null,
      warehouseId = null,
      supplierId,
      expectedDeliveryDate = null,
      paymentTerms = 'NET_30',
      deliveryLocationType = 'STORE',
      deliveryLocationId = storeId || warehouseId,
      notes = null,
      termsAndConditions = null,
      idempotencyKey = null,
      createdBy,
      items,
    } = params;

    if (!items || items.length === 0) {
      throw new AppError(400, 'Purchase order must contain at least one item');
    }

    return withDbTransaction(async () => {
      // Duplicate PO Protection via idempotencyKey
      if (idempotencyKey) {
        const existingPo = await this.getPoByIdempotencyKey(organizationId, idempotencyKey);
        if (existingPo) {
          return existingPo;
        }
      }

      const supplierRow = await dbQueryOne(
        'SELECT id FROM suppliers WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0 LIMIT 1',
        [supplierId, supplierId, organizationId]
      );
      if (!supplierRow) {
        throw new AppError(404, 'Supplier not found in organization', 'SUPPLIER_NOT_FOUND');
      }

      for (const it of items) {
        if (!Number.isFinite(it.orderedQuantity) || it.orderedQuantity <= 0) {
          throw new AppError(400, 'Ordered quantity must be positive');
        }
        if (!Number.isFinite(it.purchaseRatePaise) || it.purchaseRatePaise < 0) {
          throw new AppError(400, 'Purchase rate cannot be negative');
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

      const poId = uuidv4();
      const poNumber = await DocumentNumberingService.generate({
        organizationId,
        storeId,
        documentType: 'PURCHASE_ORDER',
      });

      const nowIso = new Date().toISOString();
      const orgRow = await dbQueryOne<{ timezone?: string }>('SELECT timezone FROM organizations WHERE id = ? OR _local_id = ?', [organizationId, organizationId]);
      const orderDate = businessDate(new Date(nowIso), orgRow?.timezone || 'Asia/Kolkata');

      // Calculate line totals and scheme benefits first so parent PO row is inserted before child rows
      let subtotalPaise = 0;
      let discountPaise = 0;
      let gstPaise = 0;
      const preparedItems: Array<{ data: any; reqLink?: { reqId: string; reqItemId: string; qty: number } }> = [];

      for (const it of items) {
        const itemId = uuidv4();
        const unit = it.purchaseUnit || 'strip';
        const convFactor = it.conversionFactor || 1.0;
        const rateRs = Money.toRupees(it.purchaseRatePaise);
        const discountPct = it.discountPct || 0;
        const gstRate = it.gstRate !== undefined ? it.gstRate : 12.0;

        const schemeResult = await SupplierSchemeEngine.evaluateInwardScheme({
          organizationId,
          supplierId,
          medicineId: it.medicineId,
          billedQuantity: it.orderedQuantity,
          purchasePrice: rateRs,
          requestedDiscountPct: discountPct,
        });

        const lineGrossPaise = it.purchaseRatePaise * it.orderedQuantity;
        const lineDiscAmtPaise = Math.round((lineGrossPaise * schemeResult.tradeDiscountPct) / 100);
        const lineTaxablePaise = lineGrossPaise - lineDiscAmtPaise;
        const lineGstPaise = Math.round((lineTaxablePaise * gstRate) / 100);

        subtotalPaise += lineGrossPaise;
        discountPaise += lineDiscAmtPaise;
        gstPaise += lineGstPaise;

        let schemeSummary = null;
        if (schemeResult.freeQuantity > 0) {
          schemeSummary = `Expected ${schemeResult.freeQuantity} free (${it.orderedQuantity}+${schemeResult.freeQuantity})`;
        }

        preparedItems.push({
          data: {
            id: itemId,
            _local_id: itemId,
            po_id: poId,
            organization_id: organizationId,
            medicine_id: it.medicineId,
            purchase_unit: unit,
            conversion_factor: convFactor,
            ordered_quantity: it.orderedQuantity,
            received_quantity: 0,
            free_quantity_expected: schemeResult.freeQuantity,
            purchase_rate_paise: it.purchaseRatePaise,
            mrp_expected_paise: it.mrpExpectedPaise || 0,
            discount_pct: schemeResult.tradeDiscountPct,
            gst_rate: gstRate,
            supplier_scheme_id: it.supplierSchemeId || null,
            scheme_summary: schemeSummary,
            effective_cost_paise: schemeResult.effectiveUnitCostPaise,
            expected_expiry_threshold_days: it.expectedExpiryThresholdDays || 180,
            required_by_date: it.requiredByDate || null,
            notes: it.notes || null,
          },
          reqLink: it.requisitionId && it.requisitionItemId
            ? { reqId: it.requisitionId, reqItemId: it.requisitionItemId, qty: it.orderedQuantity }
            : undefined,
        });
      }

      const totalPaise = subtotalPaise - discountPaise + gstPaise;

      const poHeader = await dbMutate({
        table: 'purchase_orders',
        operation: 'INSERT',
        data: {
          id: poId,
          _local_id: poId,
          organization_id: organizationId,
          region_id: regionId,
          store_id: storeId,
          warehouse_id: warehouseId,
          supplier_id: supplierId,
          po_number: poNumber,
          currency: 'INR',
          order_date: orderDate,
          expected_delivery_date: expectedDeliveryDate,
          payment_terms: paymentTerms,
          delivery_location_type: deliveryLocationType,
          delivery_location_id: deliveryLocationId,
          status: 'DRAFT',
          subtotal_paise: subtotalPaise,
          discount_paise: discountPaise,
          gst_paise: gstPaise,
          total_paise: totalPaise,
          version: 1,
          created_by: createdBy,
          notes,
          terms_and_conditions: termsAndConditions,
          idempotency_key: idempotencyKey,
        },
      });

      const poItemRecords: PurchaseOrderItem[] = [];
      for (const prep of preparedItems) {
        const rec = await dbMutate({
          table: 'purchase_order_items',
          operation: 'INSERT',
          data: prep.data,
        });
        poItemRecords.push(rec as any);

        if (prep.reqLink) {
          await dbMutate({
            table: 'purchase_order_requisition_links',
            operation: 'INSERT',
            data: {
              id: uuidv4(),
              po_id: poId,
              po_item_id: prep.data.id,
              requisition_id: prep.reqLink.reqId,
              requisition_item_id: prep.reqLink.reqItemId,
              allocated_quantity: prep.reqLink.qty,
            },
          });

          const reqItem = await dbQueryOne<any>(
            'SELECT * FROM purchase_requisition_items WHERE (id = ? OR _local_id = ?) AND organization_id = ?',
            [prep.reqLink.reqItemId, prep.reqLink.reqItemId, organizationId]
          );
          if (reqItem) {
            const newOrderedQty = Number(reqItem.ordered_quantity || 0) + prep.reqLink.qty;
            const isComplete = newOrderedQty >= Number(reqItem.requested_quantity || 0);
            await dbMutate({
              table: 'purchase_requisition_items',
              operation: 'UPDATE',
              data: {
                _local_id: reqItem._local_id || reqItem.id,
                ordered_quantity: newOrderedQty,
                status: isComplete ? 'ORDERED' : 'PENDING',
              },
              whereScope: { organization_id: organizationId },
            });
          }

          const allReqItems = await dbQuery<{ requested_quantity: number; ordered_quantity: number }>(
            'SELECT requested_quantity, ordered_quantity FROM purchase_requisition_items WHERE requisition_id = ? AND organization_id = ?',
            [prep.reqLink.reqId, organizationId]
          );
          const totalReq = allReqItems.reduce((acc, r) => acc + Number(r.requested_quantity || 0), 0);
          const totalOrd = allReqItems.reduce((acc, r) => acc + Number(r.ordered_quantity || 0), 0);
          const newStatus = totalOrd >= totalReq ? 'ORDERED' : 'PARTIALLY_ORDERED';

          await dbMutate({
            table: 'purchase_requisitions',
            operation: 'UPDATE',
            data: {
              _local_id: prep.reqLink.reqId,
              status: newStatus,
            },
            whereScope: { organization_id: organizationId },
          });
        }
      }

      // Create Initial Version Snapshot
      await dbMutate({
        table: 'purchase_order_versions',
        operation: 'INSERT',
        data: {
          id: uuidv4(),
          po_id: poId,
          version_number: 1,
          snapshot_json: JSON.stringify({ poHeader, items: poItemRecords }),
          change_reason: 'Initial PO Creation',
          changed_by: createdBy,
          created_at: nowIso,
        },
      });

      return (await this.getPoById(poId, organizationId))!;
    });
  }

  /**
   * Approve a Purchase Order
   */
  static async approvePurchaseOrder(params: {
    poId: string;
    organizationId: string;
    approvedBy: string;
    userRole: string;
  }): Promise<PurchaseOrder> {
    const { poId, organizationId, approvedBy, userRole } = params;

    return withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const locked = await dbQueryOne<any>(
        `SELECT * FROM purchase_orders WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0${lockSuffix}`,
        [poId, poId, organizationId]
      );
      if (!locked) throw new AppError(404, 'Purchase Order not found');

      if (locked.status !== 'DRAFT' && locked.status !== 'PENDING_APPROVAL') {
        throw new AppError(409, `Cannot approve PO in status: ${locked.status}`);
      }

      const policy = await ProcurementPolicyService.getPolicy(organizationId);

      if (policy.enforceMakerChecker && locked.created_by === approvedBy) {
        throw new AppError(403, 'Maker-Checker Violation: PO creator cannot approve their own PO');
      }

      const requiredRole = await ProcurementPolicyService.getRequiredApprovalRole(organizationId, Number(locked.total_paise || 0));
      const roleWeight: Record<string, number> = {
        CASHIER: 1,
        PHARMACIST: 2,
        STORE_MANAGER: 3,
        REGIONAL_MANAGER: 4,
        HQ_PROCUREMENT: 5,
        ADMIN: 10,
        OWNER: 10,
        SUPER_ADMIN: 10,
      };
      if ((roleWeight[userRole.toUpperCase()] || 1) < (roleWeight[requiredRole] || 3)) {
        throw new AppError(403, `Unauthorized: Value ₹${(Number(locked.total_paise || 0) / 100).toFixed(2)} requires ${requiredRole} approval`);
      }

      const nowIso = new Date().toISOString();
      await dbMutate({
        table: 'purchase_orders',
        operation: 'UPDATE',
        data: {
          _local_id: locked._local_id || locked.id,
          status: 'APPROVED',
          approved_by: approvedBy,
          approved_at: nowIso,
        },
        whereScope: { organization_id: organizationId },
      });

      return (await this.getPoById(poId, organizationId))!;
    });
  }

  /**
   * Amend an approved PO creating a new version (blocked once receipts exist)
   */
  static async amendPurchaseOrder(params: {
    poId: string;
    organizationId: string;
    amendedBy: string;
    changeReason: string;
    expectedDeliveryDate?: string | null;
    items: Array<{
      medicineId: string;
      purchaseUnit?: string;
      conversionFactor?: number;
      mrpExpectedPaise?: number;
      expectedExpiryThresholdDays?: number;
      orderedQuantity: number;
      purchaseRatePaise: number;
      discountPct?: number;
      gstRate?: number;
      notes?: string;
    }>;
  }): Promise<PurchaseOrder> {
    const { poId, organizationId, amendedBy, changeReason, expectedDeliveryDate, items } = params;
    if (!items || items.length === 0) {
      throw new AppError(400, 'Amended PO must contain at least one item');
    }

    return withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const po = await dbQueryOne<any>(
        `SELECT * FROM purchase_orders WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0${lockSuffix}`,
        [poId, poId, organizationId]
      );
      if (!po) throw new AppError(404, 'Purchase Order not found');

      if (['PARTIALLY_RECEIVED', 'RECEIVED', 'CLOSED', 'CANCELLED'].includes(po.status)) {
        throw new AppError(409, `Cannot amend PO in status: ${po.status}`);
      }

      const activeGrn = await dbQueryOne(
        "SELECT id FROM goods_receipts WHERE po_id = ? AND organization_id = ? AND status != 'CANCELLED' AND _deleted = 0 LIMIT 1",
        [po.id, organizationId]
      );
      if (activeGrn) {
        throw new AppError(409, 'Cannot amend PO after a Goods Receipt Note has been created against it');
      }

      if (!changeReason || !changeReason.trim()) {
        throw new AppError(400, 'Change reason is required for PO amendment');
      }

      const existingItems = await dbQuery<any>(
        'SELECT medicine_id, purchase_unit, conversion_factor, mrp_expected_paise, expected_expiry_threshold_days FROM purchase_order_items WHERE po_id = ? AND organization_id = ? AND _deleted = 0',
        [po.id, organizationId]
      );
      const existingByMed = new Map<string, any>();
      for (const ei of existingItems) existingByMed.set(ei.medicine_id, ei);

      for (const it of items) {
        if (!Number.isFinite(it.orderedQuantity) || it.orderedQuantity <= 0) {
          throw new AppError(400, 'Ordered quantity must be positive');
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

      const newVersionNumber = (Number(po.version) || 1) + 1;
      const nowIso = new Date().toISOString();

      await dbExecute('DELETE FROM purchase_order_items WHERE po_id = ? AND organization_id = ?', [po.id, organizationId]);

      let subtotalPaise = 0;
      let discountPaise = 0;
      let gstPaise = 0;
      const poItemRecords: PurchaseOrderItem[] = [];

      for (const it of items) {
        const prev = existingByMed.get(it.medicineId);
        const itemId = uuidv4();
        const discountPct = it.discountPct || 0;
        const gstRate = it.gstRate !== undefined ? it.gstRate : 12.0;

        const schemeResult = await SupplierSchemeEngine.evaluateInwardScheme({
          organizationId,
          supplierId: po.supplier_id,
          medicineId: it.medicineId,
          billedQuantity: it.orderedQuantity,
          purchasePrice: Money.toRupees(it.purchaseRatePaise),
          requestedDiscountPct: discountPct,
        });

        const lineGross = it.purchaseRatePaise * it.orderedQuantity;
        const lineDiscAmt = Math.round((lineGross * schemeResult.tradeDiscountPct) / 100);
        const lineTaxable = lineGross - lineDiscAmt;
        const lineGst = Math.round((lineTaxable * gstRate) / 100);

        subtotalPaise += lineGross;
        discountPaise += lineDiscAmt;
        gstPaise += lineGst;

        const itemRecord = await dbMutate({
          table: 'purchase_order_items',
          operation: 'INSERT',
          data: {
            id: itemId,
            _local_id: itemId,
            po_id: po.id,
            organization_id: organizationId,
            medicine_id: it.medicineId,
            purchase_unit: it.purchaseUnit || prev?.purchase_unit || 'strip',
            conversion_factor: it.conversionFactor ?? prev?.conversion_factor ?? 1.0,
            ordered_quantity: it.orderedQuantity,
            received_quantity: 0,
            free_quantity_expected: schemeResult.freeQuantity,
            purchase_rate_paise: it.purchaseRatePaise,
            mrp_expected_paise: it.mrpExpectedPaise ?? prev?.mrp_expected_paise ?? 0,
            discount_pct: schemeResult.tradeDiscountPct,
            gst_rate: gstRate,
            effective_cost_paise: schemeResult.effectiveUnitCostPaise,
            expected_expiry_threshold_days: it.expectedExpiryThresholdDays ?? prev?.expected_expiry_threshold_days ?? 180,
            notes: it.notes || null,
          },
        });
        poItemRecords.push(itemRecord as any);
      }

      const totalPaise = subtotalPaise - discountPaise + gstPaise;

      const updatedPo = await dbMutate({
        table: 'purchase_orders',
        operation: 'UPDATE',
        data: {
          _local_id: po._local_id || po.id,
          version: newVersionNumber,
          subtotal_paise: subtotalPaise,
          discount_paise: discountPaise,
          gst_paise: gstPaise,
          total_paise: totalPaise,
          expected_delivery_date: expectedDeliveryDate !== undefined ? expectedDeliveryDate : po.expected_delivery_date,
          status: 'PENDING_APPROVAL',
        },
        whereScope: { organization_id: organizationId },
      });

      await dbMutate({
        table: 'purchase_order_versions',
        operation: 'INSERT',
        data: {
          id: uuidv4(),
          po_id: po.id,
          version_number: newVersionNumber,
          snapshot_json: JSON.stringify({ updatedPo, items: poItemRecords }),
          change_reason: changeReason,
          changed_by: amendedBy,
          created_at: nowIso,
        },
      });

      return (await this.getPoById(poId, organizationId))!;
    });
  }

  /**
   * Record Supplier Confirmation Details
   */
  static async recordSupplierConfirmation(params: {
    poId: string;
    organizationId: string;
    expectedDeliveryDate?: string;
    notes?: string;
  }): Promise<PurchaseOrder> {
    const { poId, organizationId, expectedDeliveryDate, notes } = params;
    return withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const po = await dbQueryOne<any>(
        `SELECT * FROM purchase_orders WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0${lockSuffix}`,
        [poId, poId, organizationId]
      );
      if (!po) throw new AppError(404, 'Purchase Order not found');
      if (['CANCELLED', 'CLOSED', 'RECEIVED'].includes(po.status)) {
        throw new AppError(409, `Cannot confirm PO in status: ${po.status}`);
      }

      const nowIso = new Date().toISOString();
      await dbMutate({
        table: 'purchase_orders',
        operation: 'UPDATE',
        data: {
          _local_id: po._local_id || po.id,
          status: 'CONFIRMED',
          confirmed_at: nowIso,
          expected_delivery_date: expectedDeliveryDate || po.expected_delivery_date,
          notes: notes ? `${po.notes || ''}\nSupplier Confirmation: ${notes}`.trim() : po.notes,
        },
        whereScope: { organization_id: organizationId },
      });

      return (await this.getPoById(poId, organizationId))!;
    });
  }

  /**
   * Cancel a Purchase Order
   */
  static async cancelPurchaseOrder(params: {
    poId: string;
    organizationId: string;
    cancelledBy: string;
    reason: string;
  }): Promise<PurchaseOrder> {
    const { poId, organizationId, reason } = params;
    return withDbTransaction(async () => {
      const lockSuffix = isPostgresActive() ? ' FOR UPDATE' : '';
      const po = await dbQueryOne<any>(
        `SELECT * FROM purchase_orders WHERE (id = ? OR _local_id = ?) AND organization_id = ? AND _deleted = 0${lockSuffix}`,
        [poId, poId, organizationId]
      );
      if (!po) throw new AppError(404, 'Purchase Order not found');

      if (['RECEIVED', 'CLOSED', 'PARTIALLY_RECEIVED', 'CANCELLED'].includes(po.status)) {
        throw new AppError(409, `Cannot cancel PO in status: ${po.status}`);
      }

      const activeGrn = await dbQueryOne(
        "SELECT id FROM goods_receipts WHERE po_id = ? AND organization_id = ? AND status != 'CANCELLED' AND _deleted = 0 LIMIT 1",
        [po.id, organizationId]
      );
      if (activeGrn) {
        throw new AppError(409, 'Cannot cancel PO with active Goods Receipt Notes');
      }

      const links = await dbQuery<any>(
        'SELECT requisition_id, requisition_item_id, allocated_quantity FROM purchase_order_requisition_links WHERE po_id = ?',
        [po.id]
      );
      for (const link of links) {
        const reqItem = await dbQueryOne<any>(
          'SELECT * FROM purchase_requisition_items WHERE (id = ? OR _local_id = ?) AND organization_id = ?',
          [link.requisition_item_id, link.requisition_item_id, organizationId]
        );
        if (reqItem) {
          const nextOrd = Math.max(0, Number(reqItem.ordered_quantity || 0) - Number(link.allocated_quantity || 0));
          await dbMutate({
            table: 'purchase_requisition_items',
            operation: 'UPDATE',
            data: {
              _local_id: reqItem._local_id || reqItem.id,
              ordered_quantity: nextOrd,
              status: nextOrd >= Number(reqItem.requested_quantity || 0) ? 'ORDERED' : 'PENDING',
            },
            whereScope: { organization_id: organizationId },
          });
        }
        const allReqItems = await dbQuery<{ requested_quantity: number; ordered_quantity: number }>(
          'SELECT requested_quantity, ordered_quantity FROM purchase_requisition_items WHERE requisition_id = ? AND organization_id = ?',
          [link.requisition_id, organizationId]
        );
        const totalOrd = allReqItems.reduce((acc, r) => acc + Number(r.ordered_quantity || 0), 0);
        const totalReq = allReqItems.reduce((acc, r) => acc + Number(r.requested_quantity || 0), 0);
        await dbMutate({
          table: 'purchase_requisitions',
          operation: 'UPDATE',
          data: {
            _local_id: link.requisition_id,
            status: totalOrd === 0 ? 'APPROVED' : totalOrd >= totalReq ? 'ORDERED' : 'PARTIALLY_ORDERED',
          },
          whereScope: { organization_id: organizationId },
        });
      }

      const nowIso = new Date().toISOString();
      await dbMutate({
        table: 'purchase_orders',
        operation: 'UPDATE',
        data: {
          _local_id: po._local_id || po.id,
          status: 'CANCELLED',
          cancelled_at: nowIso,
          rejection_reason: reason,
        },
        whereScope: { organization_id: organizationId },
      });

      return (await this.getPoById(poId, organizationId))!;
    });
  }

  /**
   * Fetch PO by ID with items, versions, and supplier metadata
   */
  static async getPoById(id: string, organizationId: string): Promise<PurchaseOrder | null> {
    const row = await dbQueryOne<any>(
      `SELECT po.*, s.name as supplier_name
       FROM purchase_orders po
       LEFT JOIN suppliers s ON s.id = po.supplier_id OR s._local_id = po.supplier_id
       WHERE (po.id = ? OR po._local_id = ?) AND po.organization_id = ? AND po._deleted = 0`,
      [id, id, organizationId]
    );

    if (!row) return null;

    const items = await dbQuery<any>(
      `SELECT poi.*, m.name as medicine_name
       FROM purchase_order_items poi
       LEFT JOIN medicines m ON m.id = poi.medicine_id OR m._local_id = poi.medicine_id
       WHERE (poi.po_id = ? OR poi.po_id = ?) AND poi._deleted = 0`,
      [row.id, row._local_id || row.id]
    );

    const versions = await dbQuery<any>(
      `SELECT * FROM purchase_order_versions WHERE po_id = ? ORDER BY version_number ASC`,
      [row.id]
    );

    return {
      ...row,
      items,
      versions,
    } as PurchaseOrder;
  }

  /**
   * Fetch PO by Idempotency Key
   */
  static async getPoByIdempotencyKey(organizationId: string, idempotencyKey: string): Promise<PurchaseOrder | null> {
    const row = await dbQueryOne<{ id: string }>(
      `SELECT id FROM purchase_orders
       WHERE organization_id = ? AND idempotency_key = ? AND _deleted = 0 LIMIT 1`,
      [organizationId, idempotencyKey]
    );

    return row ? this.getPoById(row.id, organizationId) : null;
  }

  /**
   * List Purchase Orders with filters
   */
  static async listPurchaseOrders(params: {
    organizationId: string;
    storeId?: string | null;
    supplierId?: string | null;
    status?: PurchaseOrderStatus;
    limit?: number;
    offset?: number;
  }): Promise<{ data: PurchaseOrder[]; total: number }> {
    const { organizationId, storeId, supplierId, status } = params;
    const limit = Math.min(100, Math.max(1, Number(params.limit || 50)));
    const offset = Math.max(0, Number(params.offset || 0));

    let query = `
      SELECT po.*, s.name as supplier_name
      FROM purchase_orders po
      LEFT JOIN suppliers s ON s.id = po.supplier_id OR s._local_id = po.supplier_id
      WHERE po.organization_id = ? AND po._deleted = 0
    `;
    const values: any[] = [organizationId];

    if (storeId) {
      query += ` AND po.store_id = ?`;
      values.push(storeId);
    }
    if (supplierId) {
      query += ` AND po.supplier_id = ?`;
      values.push(supplierId);
    }
    if (status) {
      query += ` AND po.status = ?`;
      values.push(status);
    }

    const countRow = await dbQueryOne<{ total: number | string }>(`SELECT COUNT(*) as total FROM (${query}) AS subq`, values);
    const total = Number(countRow?.total || 0);

    query += ` ORDER BY po.order_date DESC, po.created_at DESC LIMIT ? OFFSET ?`;
    values.push(limit, offset);

    const rows = await dbQuery<any>(query, values);
    const data = await Promise.all(rows.map(r => this.getPoById(r.id, organizationId)));

    return { data: data.filter(Boolean) as PurchaseOrder[], total };
  }
}
