import { dbMutate, dbQuery, dbQueryOne } from '../lib/repo';
import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import { addToShortbookSchema } from '../schemas/shortbook.schema';
import { ShortbookV2Service } from '../services/inventory/shortbookV2Service';

export const shortbookRouter = Router();
const shortbookWriteRole = requireRole('OWNER', 'STORE_MANAGER', 'PHARMACIST', 'ADMIN', 'SUPER_ADMIN');

// GET /api/shortbook/consolidated
shortbookRouter.get('/consolidated', requireAuth, async (req, res, next) => {
  try {
    const clinicId = req.user?.clinic_id;
    if (!clinicId) return res.status(400).json({ error: 'Clinic assignment is required' });
    const data = await ShortbookV2Service.getConsolidatedShortbook(clinicId);
    res.json({ data });
  } catch (err) {
    next(err);
  }
});

// GET /api/shortbook
shortbookRouter.get('/', requireAuth, async (req, res, next) => {
  try {
    const clinicId = req.user?.clinic_id;
    if (!clinicId) return res.status(400).json({ error: 'Clinic assignment is required' });
    const data = await dbQuery<any>(
      'SELECT * FROM shortbook WHERE is_ordered = 0 AND clinic_id = ? AND _deleted = 0',
      [clinicId],
    );
    data.sort((a: any, b: any) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')));
    res.json({ data });
  } catch (err) {
    next(err);
  }
});

// POST /api/shortbook
shortbookRouter.post('/', requireAuth, shortbookWriteRole, async (req, res, next) => {
  try {
    const clinicId = req.user?.clinic_id;
    if (!clinicId) return res.status(400).json({ error: 'Clinic assignment is required' });
    const parsed = addToShortbookSchema.parse(req.body);
    const payload = { ...parsed, clinic_id: clinicId };

    const data = await dbMutate({ table: 'shortbook', operation: 'INSERT', data: payload });

    res.status(201).json({ data });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/shortbook/:id/ordered
shortbookRouter.patch('/:id/ordered', requireAuth, shortbookWriteRole, async (req, res, next) => {
  try {
    const clinicId = req.user?.clinic_id;
    if (!clinicId) return res.status(400).json({ error: 'Clinic assignment is required' });
    const existing = await dbQueryOne<any>(
      'SELECT * FROM shortbook WHERE (_local_id = ? OR id = ?) AND clinic_id = ? AND _deleted = 0 LIMIT 1',
      [req.params.id, req.params.id, clinicId],
    );
    if (!existing) {
      return res.status(404).json({ error: 'Shortbook item not found' });
    }
    const localId = existing._local_id || existing.id;

    const data = await dbMutate({
      table: 'shortbook',
      operation: 'UPDATE',
      data: { is_ordered: true, ordered_at: new Date().toISOString(), _local_id: localId },
      whereScope: { clinic_id: clinicId },
    });

    res.json({ data });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/shortbook/:id
shortbookRouter.delete('/:id', requireAuth, shortbookWriteRole, async (req, res, next) => {
  try {
    const clinicId = req.user?.clinic_id;
    if (!clinicId) return res.status(400).json({ error: 'Clinic assignment is required' });
    const existing = await dbQueryOne<any>(
      'SELECT * FROM shortbook WHERE (_local_id = ? OR id = ?) AND clinic_id = ? AND _deleted = 0 LIMIT 1',
      [req.params.id, req.params.id, clinicId],
    );
    if (!existing) {
      return res.status(404).json({ error: 'Shortbook item not found' });
    }
    const localId = existing._local_id || existing.id;
    await dbMutate({
      table: 'shortbook',
      operation: 'DELETE',
      data: { _local_id: localId },
      whereScope: { clinic_id: clinicId },
    });

    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

export default shortbookRouter;
