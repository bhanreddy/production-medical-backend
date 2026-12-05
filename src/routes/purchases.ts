import { v4 as uuidv4 } from 'uuid';
import { resolveCloudStoreContext } from '../services/cloudStoreContext';
import { transactionalRoute } from '../lib/transactionalRoute';
import { localMutate, queryAll, queryOne, queryRaw, queryCount } from '../lib/postgresDb';
import { dbQueryOne } from '../lib/repo';
import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../lib/appError';
import { requireAuth } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import { billScanRateLimit } from '../middleware/security';
import { supabaseAdmin } from '../config/supabase';
import { createPurchaseSchema, updatePaymentSchema, csvRowSchema } from '../schemas/purchase.schema';
import { InventoryPositionService } from '../services/inventoryPosition';
import { SupplierSchemeEngine } from '../services/commercial/supplierSchemeEngine';

import multer from 'multer';
import Anthropic from '@anthropic-ai/sdk';
import { parse as parseCsv } from 'csv-parse/sync';

export const purchasesRouter = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 25 } });

// GET /api/purchases
purchasesRouter.get('/', requireAuth, async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.max(1, Math.min(parseInt(req.query.limit as string) || 20, 100));
    const supplier_id = req.query.supplier_id as string;
    const from = req.query.from as string;
    const to = req.query.to as string;
    const status = req.query.status as string;
    const clinicId = req.user!.clinic_id!;

    const conditions: string[] = ['p.clinic_id = ?'];
    const values: any[] = [clinicId];

    if (supplier_id) { conditions.push('p.supplier_id::text = ?'); values.push(supplier_id); }
    if (status) { conditions.push('p.payment_status = ?'); values.push(status); }
    if (from) { conditions.push('p.created_at >= ?'); values.push(from); }
    if (to) { conditions.push('p.created_at <= ?'); values.push(to); }
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q) {
      conditions.push(`(p.invoice_number ILIKE ? OR p.bill_number ILIKE ? OR p.payment_status ILIKE ? OR EXISTS (
        SELECT 1 FROM suppliers vendor WHERE vendor.id = p.supplier_id AND vendor.clinic_id = p.clinic_id AND vendor.name ILIKE ?))`);
      values.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
    }

    const where = conditions.join(' AND ');
    const offset = (page - 1) * limit;

    const [totalRows, data] = await Promise.all([
      queryRaw<{ cnt: number }>(
        `SELECT COUNT(*)::int as cnt FROM purchases p WHERE p.deleted_at IS NULL AND ${where}`,
        values
      ),
      queryRaw(
        `SELECT p.*, sup.name as supplier_name
         FROM purchases p
         LEFT JOIN suppliers sup ON (sup.id::text = p.supplier_id::text OR sup._local_id::text = p.supplier_id::text)
         WHERE p.deleted_at IS NULL AND ${where}
         ORDER BY p.created_at DESC
         LIMIT ? OFFSET ?`,
        [...values, limit, offset]
      ),
    ]);
    const total = Number(totalRows[0]?.cnt ?? 0);

    for (const p of data as any[]) {
      p.suppliers = { name: p.supplier_name ?? '' };
    }

    res.json({
      data,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/purchases/:id


import { Money } from '../lib/money';

// POST /api/purchases
purchasesRouter.post('/', requireAuth, requireRole('OWNER'), transactionalRoute(async (req, res, next) => {
  try {
    const parsed = createPurchaseSchema.parse(req.body);
    const clinicId = req.user!.clinic_id!;
    
    const { organizationId, storeId, counterId, terminalId } = await resolveCloudStoreContext(clinicId, parsed);

    
    // Server-side Money calculations
    let subtotal = 0;
    let gst_amount = 0;
    let discount = 0;
    let total = 0;
    const calculatedLines = parsed.items.map(item => {
      const lineCalc = Money.calculateLineItem({
        quantity: item.quantity,
        unitPrice: item.purchase_price,
        discountPct: item.discount,
        gstRate: item.gst_rate,
      });
      subtotal = Money.add(subtotal, Money.multiply(item.quantity, item.purchase_price));
      gst_amount = Money.add(gst_amount, lineCalc.gstAmount);
      discount = Money.add(discount, lineCalc.discountAmount);
      total = Money.add(total, lineCalc.total);
      return { item, lineCalc };
    });

    const net_amount = Money.round2(total);
    const grand_total = net_amount;

    // Resolve supplier_id
    let supplierId = null;
    let supplierObj: any = null;
    if (parsed.supplier_id) {
      const supp = await queryOne('suppliers', '(_local_id=? OR id=?) AND clinic_id=?', [parsed.supplier_id, parsed.supplier_id, clinicId]);
      if (!supp) {
        throw new AppError(404, 'Supplier not found in this clinic', 'SUPPLIER_NOT_FOUND');
      }
      supplierId = (supp as any).id;
      supplierObj = supp;
    }

    // Insert purchase locally
    const purchase = await localMutate({
      table: 'purchases',
      operation: 'INSERT',
      data: {
        organization_id: organizationId,
        store_id: storeId,
        counter_id: counterId,
        terminal_id: terminalId,
        clinic_id: clinicId,
        supplier_id: supplierId,
        invoice_number: parsed.invoice_number,
        bill_number: parsed.invoice_number,
        invoice_date: parsed.invoice_date,
        bill_image_url: parsed.bill_image_url,
        notes: parsed.notes,
        subtotal,
        discount,
        gst_amount,
        net_amount,
        grand_total,
        payment_status: 'unpaid',
        paid_amount: 0,
        created_by: req.user!.id,
        _local_id: parsed._local_id,
      }
    });

    // Insert purchase items + update batch stock + update inventory position + record stock ledger
    for (const { item, lineCalc } of calculatedLines) {
      const med = await queryOne('medicines', '(_local_id=? OR id=?) AND clinic_id=?', [item.medicine_id, item.medicine_id, clinicId]);
      if (!med) {
        throw new AppError(404, `Medicine not found for ID: ${item.medicine_id}`, 'MEDICINE_NOT_FOUND');
      }
      const resolvedMedicineId = (med as any).id;

      // Evaluate procurement supplier scheme for effective unit cost & free stock
      const schemeResult = await SupplierSchemeEngine.evaluateInwardScheme({
        organizationId: organizationId || clinicId,
        supplierId,
        medicineId: resolvedMedicineId,
        billedQuantity: item.quantity,
        purchasePrice: item.purchase_price,
        requestedDiscountPct: item.discount,
      });

      const effectiveReceivedQuantity = schemeResult.totalReceivedQuantity;
      const effectiveUnitCost = schemeResult.effectiveUnitCost;
      const effectiveUnitCostPaise = schemeResult.effectiveUnitCostPaise;

      await localMutate({
        table: 'purchase_items',
        operation: 'INSERT',
        data: {
          organization_id: organizationId,
          store_id: storeId,
          clinic_id: clinicId,
          purchase_id: purchase.id,
          medicine_id: resolvedMedicineId,
          batch_number: item.batch_number,
          expiry_date: item.expiry_date,
          quantity: item.quantity,
          purchase_price: item.purchase_price,
          mrp: item.mrp,
          gst_rate: item.gst_rate,
          discount: schemeResult.tradeDiscountPct,
          total: lineCalc.total,
          _local_id: item._local_id,
        }
      });

      // Increment stock on batch with blended weighted average effective purchase rate
      const existingBatch = await queryOne('medicine_batches', 'medicine_id=? AND batch_number=? AND clinic_id=?', [resolvedMedicineId, item.batch_number, clinicId]);
      let batchIdForLedger = '';
      let newQuantityRemaining = effectiveReceivedQuantity;

      if (existingBatch) {
        const oldQty = Number((existingBatch as any).quantity_remaining ?? 0);
        const oldPp = Number((existingBatch as any).purchase_price ?? 0);
        newQuantityRemaining = oldQty + effectiveReceivedQuantity;
        const blendedPp = Money.calculateBlendedPurchasePrice({
          existingQuantity: oldQty,
          existingPurchasePrice: oldPp,
          newQuantity: effectiveReceivedQuantity,
          newPurchasePrice: effectiveUnitCost,
        });

        batchIdForLedger = (existingBatch as any).id;
        await localMutate({
          table: 'medicine_batches',
          operation: 'UPDATE',
          data: {
            _local_id: (existingBatch as any)._local_id,
            quantity_remaining: newQuantityRemaining,
            purchase_price: blendedPp,
            cost_price_paise: Money.toPaise(blendedPp),
            organization_id: organizationId,
            store_id: storeId,
          }
        });
      } else {
        const newBatch = await localMutate({
          table: 'medicine_batches',
          operation: 'INSERT',
          data: {
            organization_id: organizationId,
            store_id: storeId,
            clinic_id: clinicId,
            medicine_id: resolvedMedicineId,
            supplier_id: supplierId,
            purchase_id: purchase.id,
            batch_number: item.batch_number,
            expiry_date: item.expiry_date,
            quantity_in: effectiveReceivedQuantity,
            quantity_remaining: effectiveReceivedQuantity,
            purchase_price: effectiveUnitCost,
            cost_price_paise: effectiveUnitCostPaise,
            mrp: item.mrp,
          }
        });
        batchIdForLedger = newBatch.id;
      }

      // Adjust Enterprise Inventory Position
      if (storeId && organizationId) {
        const existingPos = await dbQueryOne(
          `SELECT id FROM inventory_positions
           WHERE organization_id = ? AND medicine_id = ? AND batch_id = ?
             AND location_type = 'STORE' AND store_id = ? AND _deleted = 0
           LIMIT 1`,
          [organizationId, resolvedMedicineId, batchIdForLedger, storeId]
        );
        if (existingPos) {
          await InventoryPositionService.adjustStock({
            organizationId,
            medicineId: resolvedMedicineId,
            batchId: batchIdForLedger,
            locationType: 'STORE',
            storeId,
            quantityDelta: effectiveReceivedQuantity,
          });
        } else {
          await InventoryPositionService.getOrCreatePosition({
            organizationId,
            medicineId: resolvedMedicineId,
            batchId: batchIdForLedger,
            locationType: 'STORE',
            storeId,
            initialStock: newQuantityRemaining,
          });
        }
      }

      // Record Immutable Stock Ledger Movement
      await localMutate({
        table: 'stock_ledger',
        operation: 'INSERT',
        data: {
          organization_id: organizationId,
          store_id: storeId,
          counter_id: counterId,
          terminal_id: terminalId,
          clinic_id: clinicId,
          medicine_id: resolvedMedicineId,
          batch_id: batchIdForLedger,
          movement_type: 'PURCHASE_RECEIPT',
          quantity_delta: effectiveReceivedQuantity,
          balance_after: newQuantityRemaining,
          reference_id: purchase.id,
          notes: schemeResult.freeQuantity > 0 ? `Inward purchase (${item.quantity} paid + ${schemeResult.freeQuantity} free)` : `Inward purchase (${item.quantity} units)`,
          performed_by: req.user!.id,
        }
      });
    }

    // Update Supplier Outstanding Payable Balance
    if (supplierId && supplierObj) {
      const currentOutstanding = Number(supplierObj.outstanding_balance || 0);
      const newOutstanding = Money.add(currentOutstanding, grand_total);
      await localMutate({
        table: 'suppliers',
        operation: 'UPDATE',
        data: {
          _local_id: supplierObj._local_id || supplierObj.id,
          outstanding_balance: newOutstanding,
        }
      });
    }

    res.status(201).json({ data: purchase });
  } catch (err) {
    next(err);
  }
}));

const updatePurchaseMetaSchema = z.object({
  invoice_number: z.string().trim().min(1).max(120).optional(),
  invoice_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  notes: z.string().max(2000).optional().nullable(),
}).refine((v) => v.invoice_number !== undefined || v.invoice_date !== undefined || v.notes !== undefined, {
  message: 'At least one purchase field is required',
});

// PUT /api/purchases/:id
purchasesRouter.put('/:id', requireAuth, requireRole('OWNER', 'ADMIN', 'STORE_MANAGER', 'SUPER_ADMIN'), async (req, res, next) => {
  try {
    const clinicId = req.user!.clinic_id!;
    const existing = await queryOne('purchases', '(_local_id=? OR id::text=?) AND clinic_id=?', [req.params.id, req.params.id, clinicId]);
    if (!existing) {
      return res.status(404).json({ error: 'Purchase not found' });
    }
    const localId = (existing as any)._local_id || (existing as any).id;

    const { invoice_number, invoice_date, notes } = updatePurchaseMetaSchema.parse(req.body);
    
    const data = await localMutate({
      table: 'purchases',
      operation: 'UPDATE',
      data: {
        ...(invoice_number !== undefined ? { invoice_number } : {}),
        ...(invoice_date !== undefined ? { invoice_date } : {}),
        ...(notes !== undefined ? { notes } : {}),
        clinic_id: clinicId,
        _local_id: localId,
      },
    });

    res.json({ data });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/purchases/:id/payment
purchasesRouter.patch('/:id/payment', requireAuth, requireRole('OWNER'), async (req, res, next) => {
  try {
    const clinicId = req.user!.clinic_id!;
    const existing = await queryOne('purchases', '(_local_id=? OR id=?) AND clinic_id=?', [req.params.id, req.params.id, clinicId]);
    if (!existing) {
      return res.status(404).json({ error: 'Purchase not found' });
    }
    const localId = (existing as any)._local_id || (existing as any).id;

    const parsed = updatePaymentSchema.parse(req.body);

    const data = await localMutate({
      table: 'purchases',
      operation: 'UPDATE',
      data: { paid_amount: parsed.paid_amount, payment_status: parsed.payment_status, _local_id: localId }
    });

    res.json({ data });
  } catch (err) {
    next(err);
  }
});

// POST /api/purchases/bill-scan (requires network — Anthropic AI)
purchasesRouter.post('/bill-scan', requireAuth, requireRole('OWNER', 'PHARMACIST', 'ADMIN', 'STORE_MANAGER', 'SUPER_ADMIN'), billScanRateLimit, async (req, res, next) => {
  try {
    const { imageBase64, mimeType } = req.body;
    if (!imageBase64 || !mimeType) {
      return res.status(400).json({ error: 'imageBase64 and mimeType are required' });
    }
    const cleanMime = String(mimeType).toLowerCase().trim();
    const mimeToExt: Record<string, string> = {
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
    };
    const ext = mimeToExt[cleanMime];
    if (!ext) {
      return res.status(400).json({ error: 'Unsupported MIME type. Allowed: image/jpeg, image/png, image/webp' });
    }
    if (!process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY === 'insert-claude-key') {
      throw new AppError(503, 'Bill OCR scanning service is not configured', 'OCR_NOT_CONFIGURED');
    }

    const buffer = Buffer.from(imageBase64, 'base64');
    if (!buffer.length || buffer.length > 5 * 1024 * 1024) {
      return res.status(400).json({ error: 'Uploaded image must be between 1 byte and 5MB' });
    }
    const isJpeg = ext === 'jpg' && buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    const isPng = ext === 'png' && buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
    const isWebp = ext === 'webp' && buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
    if (!isJpeg && !isPng && !isWebp) {
      return res.status(400).json({ error: 'Uploaded image bytes do not match declared MIME type' });
    }
    const filename = `${Date.now()}.${ext}`;
    
    // Upload image privately and return a time-limited signed URL instead of exposing a public object path
    const objectPath = `${req.user!.clinic_id!}/${filename}`;
    const { error: uploadError } = await supabaseAdmin.storage
      .from('purchase-bills')
      .upload(objectPath, buffer, { contentType: cleanMime });

    if (uploadError) throw uploadError;

    const { data: signedData } = await supabaseAdmin.storage
      .from('purchase-bills')
      .createSignedUrl(objectPath, 3600);
    const bill_image_url = signedData?.signedUrl || null;

    const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, timeout: 30000, maxRetries: 1 });

    let response;
    try {
      response = await anthropic.messages.create({
        model: 'claude-3-7-sonnet-20250219',
        max_tokens: 2000,
        system: 'You are a pharmacy bill parser. Extract structured data.',
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: { type: 'base64', media_type: (cleanMime === 'image/jpg' ? 'image/jpeg' : cleanMime) as any, data: imageBase64 }
              },
              {
                type: 'text',
                text: "Extract: supplier name, invoice number, invoice date (YYYY-MM-DD), and all line items: medicine name, batch number, expiry date (YYYY-MM-DD), quantity, MRP, purchase price, GST rate. Return ONLY valid JSON, no markdown."
              }
            ]
          }
        ]
      });
    } catch (providerErr: any) {
      const msg = String(providerErr?.message || 'OCR provider failed');
      const isTimeout = /timeout|abort/i.test(msg);
      throw new AppError(isTimeout ? 504 : 502, `OCR extraction failed: ${msg}`, isTimeout ? 'OCR_TIMEOUT' : 'OCR_PROVIDER_ERROR');
    }

    // Remove markdown fences from claude output
    let text = ((response.content[0] as any)?.text || '').trim();
    if (text.startsWith('```json')) text = text.replace(/^```json/, '');
    if (text.startsWith('```')) text = text.replace(/^```/, '');
    if (text.endsWith('```')) text = text.replace(/```$/, '');

    let parsedData: unknown;
    try {
      parsedData = JSON.parse(text.trim());
    } catch {
      throw new AppError(422, 'OCR response could not be parsed as valid bill JSON', 'OCR_PARSE_FAILED');
    }

    res.json({ data: { bill_image_url, extracted: parsedData } });
  } catch (err) {
    next(err);
  }
});

// POST /api/purchases/import-csv
purchasesRouter.post('/import-csv', requireAuth, requireRole('OWNER', 'SUPER_ADMIN'), upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No CSV file uploaded' });

    const records = parseCsv(req.file.buffer, { columns: true, skip_empty_lines: true });
    const clinicId = req.user!.clinic_id!;
    const clinicRow: any = await queryOne('clinics', '(id = ? OR _local_id = ?)', [clinicId, clinicId]);
    const organizationId = clinicRow?.organization_id || null;

    let success = 0;
    let failed = 0;
    const errors = [];

    for (const record of records) {
      try {
        const validated = csvRowSchema.parse(record);
        
        // Convert MM/YYYY -> YYYY-MM-DD
        const [mm, yyyy] = validated.expiry_date.split('/');
        const lastDay = new Date(Number(yyyy), Number(mm), 0).getDate();
        const expiryIso = `${yyyy}-${mm.padStart(2, '0')}-${lastDay.toString().padStart(2, '0')}`;

        // Deduplicate existing medicine within clinic/org before inserting
        const existingMed: any = await queryOne(
          'medicines',
          'clinic_id = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?)) AND deleted_at IS NULL',
          [clinicId, validated.medicine_name]
        );
        const med = existingMed || (await localMutate({
          table: 'medicines',
          operation: 'INSERT',
          data: {
            clinic_id: clinicId,
            organization_id: organizationId,
            name: validated.medicine_name.trim(),
            generic_name: validated.generic_name || null,
            manufacturer: validated.manufacturer || null,
            gst_rate: validated.gst_rate,
            is_active: true,
          }
        }));

        // Create batch locally
        await localMutate({
          table: 'medicine_batches',
          operation: 'INSERT',
          data: {
            clinic_id: clinicId,
            organization_id: organizationId,
            medicine_id: med.id || med._local_id,
            batch_number: validated.batch_number,
            expiry_date: expiryIso,
            quantity_in: validated.quantity,
            quantity_remaining: validated.quantity,
            purchase_price: validated.purchase_price,
            mrp: validated.mrp,
          }
        });

        success++;
      } catch (e: any) {
        failed++;
        errors.push({ row: record, reason: e.message });
      }
    }

    res.json({ success, failed, errors });
  } catch (err) {
    next(err);
  }
});


// --- PURCHASE ORDERS ---

// GET /api/purchases/purchase-orders
purchasesRouter.get('/purchase-orders', requireAuth, async (req, res, next) => {
  try {
    const data = await queryAll('purchase_orders', 'clinic_id = ?', [req.user!.clinic_id!]);
    data.sort((a: any, b: any) => String(b.order_date ?? '').localeCompare(String(a.order_date ?? '')));
    res.json({ data });
  } catch (err) {
    next(err);
  }
});

const legacyPoLineSchema = z.object({
  medicine_id: z.string().min(1).optional(),
  medicine_name: z.string().trim().min(1).max(200).optional(),
  quantity: z.number().finite().positive(),
  unit_price: z.number().finite().min(0).optional(),
}).refine((l) => Boolean(l.medicine_id || l.medicine_name), {
  message: 'Each PO line requires medicine_id or medicine_name',
});

const legacyPoSchema = z.object({
  supplier_id: z.string().min(1).optional(),
  notes: z.string().max(2000).optional().nullable(),
  lines: z.array(legacyPoLineSchema).min(1).max(500),
});

const ALLOWED_LEGACY_PO_TRANSITIONS: Record<string, Set<string>> = {
  DRAFT: new Set(['SUBMITTED', 'APPROVED', 'SENT', 'CANCELLED']),
  SUBMITTED: new Set(['APPROVED', 'SENT', 'CANCELLED']),
  APPROVED: new Set(['SENT', 'ORDERED', 'CANCELLED']),
  SENT: new Set(['CANCELLED']),
  ORDERED: new Set(['CANCELLED']),
  RECEIVED: new Set(['CLOSED']),
};

// POST /api/purchases/purchase-orders
purchasesRouter.post('/purchase-orders', requireAuth, requireRole('OWNER'), async (req, res, next) => {
  try {
    const clinicId = req.user!.clinic_id!;
    const { supplier_id, notes, lines } = legacyPoSchema.parse(req.body);
    if (supplier_id) {
      const supp = await queryOne('suppliers', '(_local_id=? OR id=?) AND clinic_id=?', [supplier_id, supplier_id, clinicId]);
      if (!supp) throw new AppError(404, 'Supplier not found in this clinic', 'SUPPLIER_NOT_FOUND');
    }
    const poNumber = `PO-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${uuidv4().slice(0, 8).toUpperCase()}`;

    const data = await localMutate({
      table: 'purchase_orders',
      operation: 'INSERT',
      data: {
        clinic_id: clinicId,
        supplier_id: supplier_id || null,
        po_number: poNumber,
        status: 'DRAFT',
        order_date: new Date().toISOString().slice(0, 10),
        notes: notes || null,
        lines_json: JSON.stringify(lines || [])
      }
    });

    res.status(201).json({ data });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/purchases/purchase-orders/:id/status
purchasesRouter.patch('/purchase-orders/:id/status', requireAuth, requireRole('OWNER'), async (req, res, next) => {
  try {
    const clinicId = req.user!.clinic_id!;
    const existing = await queryOne('purchase_orders', '(_local_id=? OR id=?) AND clinic_id=?', [req.params.id, req.params.id, clinicId]);
    if (!existing) {
      return res.status(404).json({ error: 'Purchase order not found' });
    }
    const localId = (existing as any)._local_id || (existing as any).id;

    const { status } = z
      .object({ status: z.enum(['DRAFT', 'SUBMITTED', 'APPROVED', 'SENT', 'ORDERED', 'RECEIVED', 'CLOSED', 'CANCELLED']) })
      .parse(req.body);
    const currentStatus = String((existing as any).status || 'DRAFT').toUpperCase();
    const allowed = ALLOWED_LEGACY_PO_TRANSITIONS[currentStatus];
    if (status !== currentStatus && (!allowed || !allowed.has(status))) {
      throw new AppError(409, `Invalid purchase order status transition from ${currentStatus} to ${status}`, 'INVALID_STATUS_TRANSITION');
    }

    const data = await localMutate({
      table: 'purchase_orders',
      operation: 'UPDATE',
      data: {
        _local_id: localId,
        status
      }
    });
    res.json({ data });
  } catch (err) {
    next(err);
  }
});

// --- PURCHASE RETURNS ---

// GET /api/purchases/purchase-returns
purchasesRouter.get('/purchase-returns', requireAuth, async (req, res, next) => {
  try {
    const data = await queryAll('purchase_returns', 'clinic_id = ?', [req.user!.clinic_id!]);
    data.sort((a: any, b: any) => String(b.return_date ?? '').localeCompare(String(a.return_date ?? '')));
    res.json({ data });
  } catch (err) {
    next(err);
  }
});

// POST /api/purchases/purchase-returns
purchasesRouter.post('/purchase-returns', requireAuth, requireRole('OWNER'), transactionalRoute(async (req, res, next) => {
  try {
    const { supplier_id, reference_note, lines } = z.object({ supplier_id: z.string().uuid(), reference_note: z.string().max(2000).optional(), lines: z.array(z.object({ batchId: z.string().uuid(), quantity: z.number().int().positive() })).min(1).max(500) }).parse(req.body);
    if (!(await queryOne('suppliers', 'id = ? AND clinic_id = ?', [supplier_id, req.user!.clinic_id!]))) throw new AppError(404, 'Supplier not found');
    if (!lines || !lines.length) {
      return res.status(400).json({ error: 'Return requires at least one line' });
    }

    const now = new Date().toISOString();
    let totalValue = 0;
    
    // Create the purchase return row
    const returnHeader = await localMutate({
      table: 'purchase_returns',
      operation: 'INSERT',
      data: {
        clinic_id: req.user!.clinic_id!,
        supplier_id,
        return_date: now.slice(0, 10),
        reference_note: reference_note || null,
        status: 'POSTED',
        total_value: 0 // Will update later
      }
    });

    const returnId = returnHeader.id;
    const returnLocalId = returnHeader._local_id;
    const clinicId = req.user!.clinic_id!;

    for (const ln of lines) {
      const [batch] = await queryRaw('SELECT * FROM medicine_batches WHERE (id = ? OR _local_id = ?) AND clinic_id = ? AND deleted_at IS NULL FOR UPDATE', [ln.batchId, ln.batchId, clinicId]);
      if (batch?.supplier_id && batch.supplier_id !== supplier_id) throw new AppError(400, 'Batch belongs to another supplier');
      if (!batch) {
        throw new AppError(404, 'Batch not found');
      }
      
      const onHand = Number((batch as any).quantity_remaining ?? 0);
      if (onHand < ln.quantity) {
        throw new AppError(409, `Insufficient stock to return for batch ${(batch as any).batch_number}`);
      }

      const rate = Number((batch as any).purchase_price ?? 0);
      const lineTotal = Math.round(ln.quantity * rate * 100) / 100;
      totalValue += lineTotal;

      // Update quantity remaining on batch
      await localMutate({
        table: 'medicine_batches',
        operation: 'UPDATE',
        data: {
          _local_id: (batch as any)._local_id,
          quantity_remaining: onHand - ln.quantity
        }
      });

      // Adjust Enterprise Inventory Position
      const batchStoreId = (batch as any).store_id || null;
      const batchOrgId = (batch as any).organization_id || null;
      if (batchStoreId && batchOrgId) {
        const existingPos = await dbQueryOne(
          `SELECT id FROM inventory_positions
           WHERE organization_id = ? AND medicine_id = ? AND batch_id = ?
             AND location_type = 'STORE' AND store_id = ? AND _deleted = 0
           LIMIT 1`,
          [batchOrgId, (batch as any).medicine_id, (batch as any).id || (batch as any)._local_id, batchStoreId]
        );
        if (existingPos) {
          await InventoryPositionService.adjustStock({
            organizationId: batchOrgId,
            medicineId: (batch as any).medicine_id,
            batchId: (batch as any).id || (batch as any)._local_id,
            locationType: 'STORE',
            storeId: batchStoreId,
            quantityDelta: -ln.quantity,
          });
        }
      }

      // Insert Immutable Stock Ledger Movement
      await localMutate({
        table: 'stock_ledger',
        operation: 'INSERT',
        data: {
          organization_id: batchOrgId,
          store_id: batchStoreId,
          clinic_id: clinicId,
          medicine_id: (batch as any).medicine_id,
          batch_id: (batch as any).id,
          movement_type: 'PURCHASE_RETURN',
          quantity_delta: -ln.quantity,
          balance_after: onHand - ln.quantity,
          reference_id: returnId,
          notes: reference_note || 'Purchase return to supplier',
          performed_by: req.user!.id,
        }
      });

      // Insert line
      await localMutate({
        table: 'purchase_return_lines',
        operation: 'INSERT',
        data: {
          clinic_id: clinicId,
          return_id: returnId,
          batch_id: ln.batchId,
          medicine_id: (batch as any).medicine_id,
          quantity: ln.quantity,
          rate
        }
      });
    }

    // Update total value in header
    const roundedTotal = Math.round(totalValue * 100) / 100;
    await localMutate({
      table: 'purchase_returns',
      operation: 'UPDATE',
      data: {
        _local_id: returnLocalId,
        total_value: roundedTotal
      }
    });

    // Decrement supplier outstanding balance
    const supplier = await queryOne('suppliers', '(_local_id = ? OR id = ?) AND clinic_id = ?', [supplier_id, supplier_id, clinicId]);
    if (supplier) {
      const currentOutstanding = Number((supplier as any).outstanding_balance ?? 0);
      await localMutate({
        table: 'suppliers',
        operation: 'UPDATE',
        data: {
          _local_id: (supplier as any)._local_id,
          outstanding_balance: Math.max(0, currentOutstanding - roundedTotal)
        }
      });
    }

    res.status(201).json({ data: { ...returnHeader, total_value: roundedTotal } });
  } catch (err: any) {
    next(err);
  }
}));

purchasesRouter.get('/:id', requireAuth, async (req, res, next) => {
  try {
    const clinicId = req.user!.clinic_id!;
    const purchase = await queryOne('purchases', '(_local_id=? OR id=?) AND clinic_id=?', [req.params.id, req.params.id, clinicId]);
    if (!purchase) return res.status(404).json({ error: 'Purchase not found' });

    const purchaseId = (purchase as any).id;
    const purchaseItems = await queryAll('purchase_items', 'purchase_id=?', [purchaseId]);

    // Attach medicine names (in batch)
    const medicineIds = purchaseItems.map((item: any) => item.medicine_id).filter(Boolean);
    if (medicineIds.length > 0) {
      const placeholders = medicineIds.map(() => '?').join(',');
      const medicines = await queryRaw(
        `SELECT id, _local_id, name, generic_name FROM medicines WHERE (_local_id IN (${placeholders}) OR id IN (${placeholders})) AND _deleted = 0`,
        [...medicineIds, ...medicineIds]
      );
      const medicineMap = new Map();
      for (const med of medicines) {
        medicineMap.set(med.id, med);
        medicineMap.set(med._local_id, med);
      }
      for (const item of purchaseItems) {
        if (item.medicine_id) {
          const med = medicineMap.get(item.medicine_id);
          item.medicines = { name: med?.name ?? '', generic_name: med?.generic_name ?? '' };
        } else {
          item.medicines = { name: '', generic_name: '' };
        }
      }
    } else {
      for (const item of purchaseItems) {
        item.medicines = { name: '', generic_name: '' };
      }
    }

    res.json({ data: { ...purchase, purchase_items: purchaseItems } });
  } catch (err) {
    next(err);
  }
});

export default purchasesRouter;
