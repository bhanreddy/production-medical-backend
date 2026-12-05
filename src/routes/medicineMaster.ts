import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth';
import { supabaseAdmin } from '../config/supabase';

const medicineMasterRouter = Router();

const barcodeParamSchema = z.string().trim().min(1).max(100);

function sanitizePostgrestSearch(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[,()*%;\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

medicineMasterRouter.get('/master/search', requireAuth, async (req, res, next) => {
  try {
    const q = sanitizePostgrestSearch(req.query.q);
    if (q.length < 2) {
      return res.json({ data: [] });
    }

    const { data, error } = await supabaseAdmin
      .from('medicine_master')
      .select('name, generic_name, manufacturer, hsn_code, gst_rate, schedule, barcode, category, unit')
      .eq('is_active', true)
      .or(`name.ilike.%${q}%,generic_name.ilike.%${q}%`)
      .limit(50);

    if (error) throw error;
    res.json({ data: data || [] });
  } catch (err) {
    next(err);
  }
});

medicineMasterRouter.get('/master/barcode/:barcode', requireAuth, async (req, res, next) => {
  try {
    const parsed = barcodeParamSchema.safeParse(req.params.barcode);
    if (!parsed.success) {
      return res.status(400).json({ error: { message: 'Invalid barcode', code: 'INVALID_BARCODE' } });
    }
    const barcode = parsed.data;

    const { data, error } = await supabaseAdmin
      .from('medicine_master')
      .select('name, generic_name, manufacturer, hsn_code, gst_rate, schedule, barcode, category, unit')
      .eq('is_active', true)
      .eq('barcode', barcode)
      .maybeSingle();

    if (error) throw error;
    if (!data) {
      return res.status(404).json({ error: { message: 'Master record not found', code: 'NOT_FOUND' } });
    }
    res.json({ data });
  } catch (err) {
    next(err);
  }
});

export default medicineMasterRouter;
