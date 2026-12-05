import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { supabaseAdmin } from '../config/supabase';
import { verifySuperAdminSchoolMiddleware } from '../middleware/verifySuperAdminSchool';

const router = Router();

const listShopsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(50000).default(0),
});

const createShopSchema = z.object({
  medical_name: z.string().trim().min(2).max(200),
  owner_name: z.string().trim().min(2).max(200),
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(128),
  gst_number: z.string().trim().length(15),
  drug_license_number: z.string().trim().min(3).max(100),
  address_line_1: z.string().trim().min(3).max(300),
  address_line_2: z.string().trim().max(300).optional(),
  city: z.string().trim().min(2).max(100),
  state: z.string().trim().min(2).max(100),
  pincode: z.string().trim().regex(/^\d{6}$/, 'Pincode must be 6 digits'),
  phone_number: z.string().trim().regex(/^\+?\d{10,15}$/),
  logo_url: z.string().url().optional(),
});

const ensureMedicalProject = (_req: Request, res: Response, next: NextFunction) => {
  const url = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) {
    return res.status(503).json({
      success: false,
      error: 'Medical Supabase client is not configured on the server. Please check environment variables.',
    });
  }
  next();
};

/**
 * @route   GET /api/superadmin/shops
 * @desc    Get paginated medical shops (medical_profile)
 */
router.get('/shops', verifySuperAdminSchoolMiddleware, ensureMedicalProject, async (req: Request, res: Response) => {
  try {
    const parsedQuery = listShopsQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      return res.status(400).json({ success: false, error: 'Invalid pagination query parameters' });
    }
    const { limit, offset } = parsedQuery.data;

    const { data, count, error } = await supabaseAdmin
      .from('medical_profile')
      .select('*', { count: 'exact' })
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) throw error;

    res.status(200).json({
      success: true,
      data: data || [],
      pagination: { limit, offset, total: count ?? (data?.length || 0) },
    });
  } catch (error: any) {
    console.error('[medicalSuperadmin] Failed to fetch medical shops:', error?.message);
    res.status(503).json({ success: false, error: 'Failed to fetch medical shops' });
  }
});

/**
 * @route   POST /api/superadmin/shops
 * @desc    Create medical shop + auth user on medical Supabase project
 */
router.post('/shops', verifySuperAdminSchoolMiddleware, ensureMedicalProject, async (req: Request, res: Response) => {
  let createdUserId: string | undefined;
  try {
    const parsed = createShopSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: 'Validation failed',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    const {
      medical_name,
      owner_name,
      email,
      password,
      gst_number,
      drug_license_number,
      address_line_1,
      address_line_2,
      city,
      state,
      pincode,
      phone_number,
      logo_url,
    } = parsed.data;

    const { data: authData, error: authError } = await supabaseAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name: owner_name },
    });

    if (authError || !authData?.user) {
      const msg = authError?.message || '';
      const isConflict = /already|exists|registered/i.test(msg);
      return res.status(isConflict ? 409 : 400).json({
        success: false,
        error: isConflict ? 'An account with this email already exists' : 'Could not create auth user',
      });
    }

    createdUserId = authData.user.id;

    const { data, error } = await supabaseAdmin
      .from('medical_profile')
      .insert([
        {
          user_id: createdUserId,
          email,
          medical_name,
          owner_name,
          gst_number,
          drug_license_number,
          address_line_1,
          address_line_2: address_line_2 || null,
          city,
          state,
          pincode,
          phone_number,
          logo_url: logo_url || null,
        },
      ])
      .select()
      .single();

    if (error) {
      await supabaseAdmin.auth.admin.deleteUser(createdUserId).catch(() => {});
      const isConflict = error.code === '23505';
      return res.status(isConflict ? 409 : 500).json({
        success: false,
        error: isConflict ? 'Medical profile already exists' : 'Failed to create medical shop profile',
      });
    }

    res.status(201).json({
      success: true,
      data,
    });
  } catch (error: any) {
    if (createdUserId) {
      await supabaseAdmin.auth.admin.deleteUser(createdUserId).catch(() => {});
    }
    console.error('[medicalSuperadmin] Failed to create medical shop:', error?.message);
    res.status(500).json({ success: false, error: 'Failed to create medical shop' });
  }
});

export const medicalSuperadminRouter = router;
