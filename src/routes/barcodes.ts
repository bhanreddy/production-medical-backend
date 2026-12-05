import { Router, type Request } from 'express';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { AppError } from '../lib/appError';
import { requireAuth } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import { dbMutate, dbQuery, dbQueryOne } from '../lib/repo';
import { BARCODE_TYPES, PRODUCT_UNITS } from '../domain/units';

export const barcodesRouter = Router();

async function resolveOrganizationId(req: Request): Promise<string> {
  if (req.user?.organization_id) return String(req.user.organization_id);
  if (req.user?.organizationId) return String(req.user.organizationId);
  if (req.user?.clinic_id) {
    const clinic = await dbQueryOne<{ organization_id?: string | null }>(
      'SELECT organization_id FROM clinics WHERE (id = ? OR _local_id = ?) AND _deleted = 0 LIMIT 1',
      [req.user.clinic_id, req.user.clinic_id],
    );
    if (clinic?.organization_id) return String(clinic.organization_id);
  }
  throw new AppError(403, 'Choose a pharmacy before managing barcodes');
}

async function findMedicine(id: string, orgId: string) {
  return await dbQueryOne<any>(
    `SELECT * FROM medicines
     WHERE (id = ? OR _local_id = ?)
       AND (organization_id = ? OR (organization_id IS NULL AND clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0)))
       AND _deleted = 0 AND is_active = 1
     LIMIT 1`,
    [id, id, orgId, orgId],
  );
}

const barcodeSchema = z.object({
  medicine_id: z.string().min(1),
  barcode: z.string().trim().min(1).max(128),
  barcode_type: z.enum(BARCODE_TYPES).default('MANUFACTURER'),
  unit_type: z.enum(PRODUCT_UNITS).default('STRIP'),
  conversion_factor: z.number().finite().positive().default(1),
  is_primary: z.boolean().default(false),
});

// GET /api/barcodes/lookup?code=
barcodesRouter.get('/lookup', requireAuth, async (req, res, next) => {
  try {
    const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
    if (!code) {
      return res.status(400).json({ error: 'code query param is required' });
    }

    const orgId = await resolveOrganizationId(req);

    const barcodeRow = await dbQueryOne<any>(
      'SELECT * FROM product_barcodes WHERE barcode = ? AND organization_id = ? AND _deleted = 0 LIMIT 1',
      [code, orgId],
    );

    if (barcodeRow) {
      const medicine = await findMedicine(barcodeRow.medicine_id, orgId);
      if (!medicine) throw new AppError(404, 'Product not found for barcode');

      return res.json({
        data: {
          barcode: barcodeRow,
          medicine,
          matched_via: 'alternate_barcode',
        },
      });
    }

    const medicineRow = await dbQueryOne<any>(
      `SELECT * FROM medicines
       WHERE primary_barcode = ?
         AND (organization_id = ? OR (organization_id IS NULL AND clinic_id IN (SELECT clinic_id FROM stores WHERE organization_id = ? AND _deleted = 0)))
         AND _deleted = 0 AND is_active = 1
       LIMIT 1`,
      [code, orgId, orgId],
    );

    if (medicineRow) {
      return res.json({
        data: {
          barcode: {
            barcode: code,
            barcode_type: 'MANUFACTURER',
            unit_type: medicineRow.unit || 'UNIT',
            conversion_factor: 1.0,
            is_primary: 1,
          },
          medicine: medicineRow,
          matched_via: 'primary_barcode',
        },
      });
    }

    res.status(404).json({ error: 'Product not found for barcode' });
  } catch (err) {
    next(err);
  }
});

// GET /api/barcodes/medicine/:medicineId
barcodesRouter.get('/medicine/:medicineId', requireAuth, async (req, res, next) => {
  try {
    const orgId = await resolveOrganizationId(req);
    const medicine = await findMedicine(req.params.medicineId, orgId);
    if (!medicine) throw new AppError(404, 'Medicine not found');

    const barcodes = await dbQuery(
      'SELECT * FROM product_barcodes WHERE medicine_id = ? AND organization_id = ? AND _deleted = 0',
      [medicine.id, orgId],
    );
    res.json({ data: barcodes });
  } catch (err) {
    next(err);
  }
});

// POST /api/barcodes
barcodesRouter.post('/', requireAuth, requireRole('PHARMACIST', 'OWNER'), async (req, res, next) => {
  try {
    const { medicine_id, barcode, barcode_type, unit_type, conversion_factor, is_primary } =
      barcodeSchema.parse(req.body);
    const orgId = await resolveOrganizationId(req);
    const medicine = await findMedicine(medicine_id, orgId);
    if (!medicine) throw new AppError(404, 'Medicine not found');

    const existing = await dbQueryOne(
      'SELECT id FROM product_barcodes WHERE organization_id = ? AND barcode = ? AND _deleted = 0 LIMIT 1',
      [orgId, barcode],
    );

    if (existing) {
      return res.status(409).json({ error: `Barcode ${barcode} already registered in organization` });
    }

    const id = uuidv4();
    const now = new Date().toISOString();

    await dbMutate({
      table: 'product_barcodes',
      operation: 'INSERT',
      data: {
        id,
        _local_id: id,
        organization_id: orgId,
        medicine_id: medicine.id,
        barcode,
        barcode_type,
        unit_type,
        conversion_factor,
        is_primary: is_primary ? 1 : 0,
        created_at: now,
        updated_at: now,
      },
    });

    const created = await dbQueryOne('SELECT * FROM product_barcodes WHERE id = ? LIMIT 1', [id]);
    res.status(201).json({ data: created });
  } catch (err) {
    next(err);
  }
});

export default barcodesRouter;
