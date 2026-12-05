import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth';
import { requireRole } from '../middleware/rbac';
import { enforcePlan } from '../middleware/planEnforcement';
import { supabaseAdmin } from '../config/supabase';
import { dbQueryOne, isPostgresActive } from '../lib/repo';
import { invalidateUserProfile } from '../lib/supabaseIdentity';
import { register, login, refresh, logout } from '../controllers/auth.controller';

export const authRouter = Router();

authRouter.post('/register', register);
authRouter.post('/login', login);
authRouter.post('/refresh', refresh);
authRouter.post('/logout', logout);

authRouter.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

const inviteSchema = z.object({
  email: z.string().trim().email().max(254),
  role: z.enum([
    'SUPER_ADMIN',
    'OWNER',
    'ADMIN',
    'HQ_PROCUREMENT',
    'REGIONAL_MANAGER',
    'STORE_MANAGER',
    'PHARMACIST',
    'CASHIER',
    'DOCTOR',
    'STAFF',
    'VIEWER',
  ]),
  clinic_id: z.string().uuid().optional(),
});

// POST /invite - Invite user to clinic
authRouter.post(
  '/invite',
  requireAuth,
  requireRole('SUPER_ADMIN', 'OWNER', 'ADMIN'),
  enforcePlan,
  async (req, res, next) => {
    try {
      const parsed = inviteSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: 'Invalid invitation payload',
          details: parsed.error.flatten().fieldErrors,
        });
      }

      const { email, role, clinic_id } = parsed.data;

      // Prevent privilege escalation: only an authenticated SUPER_ADMIN can provision SUPER_ADMIN
      if (role === 'SUPER_ADMIN' && req.user?.role !== 'SUPER_ADMIN') {
        return res.status(403).json({
          error: 'Forbidden: Only SUPER_ADMIN can invite SUPER_ADMIN users',
        });
      }

      const assignedClinic =
        req.user?.role === 'SUPER_ADMIN' ? clinic_id ?? req.user?.clinic_id ?? null : req.user?.clinic_id ?? null;

      if (!assignedClinic && role !== 'SUPER_ADMIN') {
        return res.status(400).json({ error: 'clinic_id is required when inviting clinic users' });
      }

      if (assignedClinic) {
        if (isPostgresActive()) {
          const clinicRow = await dbQueryOne<{ id: string }>(
            'SELECT id FROM clinics WHERE id = ? AND deleted_at IS NULL LIMIT 1',
            [assignedClinic],
          );
          if (!clinicRow) {
            return res.status(404).json({ error: 'Target clinic not found' });
          }
        } else {
          const { data: clinicRow, error: clinicErr } = await supabaseAdmin
            .from('clinics')
            .select('id, deleted_at')
            .eq('id', assignedClinic)
            .maybeSingle();
          if (clinicErr) throw clinicErr;
          if (!clinicRow || clinicRow.deleted_at) {
            return res.status(404).json({ error: 'Target clinic not found' });
          }
        }
      }

      // Max users enforcement: count active non-deleted users in assigned clinic
      if (assignedClinic && req.user?.role !== 'SUPER_ADMIN') {
        const limits = (req as any).planLimits;
        let activeUserCount = 0;
        if (isPostgresActive()) {
          const countRow = await dbQueryOne<{ cnt: string | number }>(
            'SELECT COUNT(*) AS cnt FROM users WHERE clinic_id = ? AND is_active = true AND deleted_at IS NULL',
            [assignedClinic],
          );
          activeUserCount = Number(countRow?.cnt || 0);
        } else {
          const { count, error: countErr } = await supabaseAdmin
            .from('users')
            .select('id', { count: 'exact', head: true })
            .eq('clinic_id', assignedClinic)
            .eq('is_active', true)
            .is('deleted_at', null);
          if (countErr) throw countErr;
          activeUserCount = count ?? 0;
        }
        if (activeUserCount >= (limits?.max_users || 1)) {
          return res.status(402).json({
            error: { message: `Plan user limit (${limits?.max_users || 1}) reached. Upgrade your plan.` },
          });
        }
      }

      // Send magic link invite
      const { data: authData, error: authError } = await supabaseAdmin.auth.admin.inviteUserByEmail(email);
      if (authError || !authData?.user) {
        return res.status(400).json({ error: authError?.message || 'Unable to send user invitation' });
      }

      const { data: user, error: userError } = await supabaseAdmin
        .from('users')
        .insert([
          {
            id: authData.user.id,
            _local_id: authData.user.id,
            clinic_id: assignedClinic,
            full_name: email.split('@')[0],
            email,
            role,
            is_active: true,
          },
        ])
        .select('id, clinic_id, full_name, email, role, is_active')
        .single();

      if (userError) {
        await supabaseAdmin.auth.admin.deleteUser(authData.user.id).catch(() => {});
        throw userError;
      }

      res.json({ user });
    } catch (err) {
      next(err);
    }
  },
);
