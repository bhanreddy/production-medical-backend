import { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { AuthUser, Role } from '../types';
import { localDb } from '../local-db';
import { ensureCloudPosDirectory } from '../services/cloudPosDirectory';
import { getSupabaseUser, getUserProfile } from '../lib/supabaseIdentity';
import { AppError } from '../lib/appError';
import { userApiRateLimit } from './security';
import { dbExecute, dbQueryOne, isPostgresActive, isUuid } from '../lib/repo';
import { logger } from '../lib/logger';

export { requireRole } from './rbac';

const VALID_ROLES = new Set<Role>([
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
]);

async function applyImpersonation(
  req: Request,
  userId: string,
  role: string,
  baseClinicId: string | null,
): Promise<{ clinicId: string | null; isImpersonating: boolean }> {
  const impersonateHeader = req.headers['x-impersonate-clinic'];
  if (!impersonateHeader || role !== 'SUPER_ADMIN') {
    return { clinicId: baseClinicId, isImpersonating: false };
  }
  if (typeof impersonateHeader !== 'string' || !isUuid(impersonateHeader.trim())) {
    throw new AppError(400, 'Invalid x-impersonate-clinic UUID', 'INVALID_IMPERSONATE_CLINIC');
  }

  const targetClinicId = impersonateHeader.trim();
  if (isPostgresActive()) {
    const clinicRow = await dbQueryOne<{ id: string }>(
      'SELECT id FROM clinics WHERE (id = ? OR _local_id = ?) AND deleted_at IS NULL LIMIT 1',
      [targetClinicId, targetClinicId],
    );
    if (!clinicRow) {
      throw new AppError(404, 'Impersonated clinic not found', 'CLINIC_NOT_FOUND');
    }
    // Best-effort immutable audit trail for super admin tenant impersonation
    dbExecute(
      `INSERT INTO audit_logs (id, clinic_id, user_id, action, table_name, record_id, new_data, ip_address)
       VALUES (?, ?, ?, 'SUPER_ADMIN_IMPERSONATE', 'clinics', ?, ?::jsonb, ?)`,
      [
        randomUUID(),
        clinicRow.id,
        isUuid(userId) ? userId : null,
        clinicRow.id,
        JSON.stringify({ method: req.method, path: req.originalUrl }),
        req.ip || null,
      ],
    ).catch(() => {});
  }

  return { clinicId: targetClinicId, isImpersonating: true };
}

export const requireAuth = async (req: Request, res: Response, next: NextFunction) => {
  // Parent router authentication is reusable within this request only.
  if (req.user) return next();
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Missing or invalid authorization header' });
    }

    const token = authHeader.split(' ')[1];
    const jwtSecret = process.env.JWT_SECRET;

    /* ─── Path 1: Custom JWT (issued by Express /auth/login) ─── */
    if (jwtSecret) {
      try {
        const payload = jwt.verify(token, jwtSecret) as {
          sub: string;
          clinic_id: string;
          role: string;
          plan: string;
          token_use?: string;
          exp?: number;
          iat?: number;
        };

        if (payload.token_use === 'refresh' || (payload.token_use === undefined && payload.exp && payload.iat && payload.exp - payload.iat > 86400)) {
          return res.status(401).json({ error: 'An access token is required' });
        }

        // Check local DB first for fast offline execution and test speed
        let resolvedUser: any = null;
        if (!process.env.DATABASE_URL) {
          try {
            resolvedUser = localDb.prepare('SELECT id, role, clinic_id, is_active, _deleted FROM users WHERE id = ? OR _local_id = ?').get(payload.sub, payload.sub);
          } catch {}
        }

        if (!resolvedUser) {
          const profile = await getUserProfile(payload.sub);
          if (profile.error && profile.error.code !== 'PGRST116') return res.status(503).json({ error: 'Account verification is temporarily unavailable. Please retry.' });
          resolvedUser = profile.data;
        }

        if (resolvedUser) {
          if (resolvedUser.is_active === false || resolvedUser.is_active === 0 || resolvedUser._deleted || resolvedUser.deleted_at) {
            return res.status(403).json({ error: 'Your account is inactive. Contact your administrator.' });
          }
          if (!resolvedUser.role || !VALID_ROLES.has(resolvedUser.role as Role)) {
            return res.status(403).json({ error: 'Your account role is not configured. Contact your administrator.' });
          }
          if (!resolvedUser.clinic_id && resolvedUser.role !== 'SUPER_ADMIN') {
            return res.status(403).json({ error: { message: 'Your account setup is incomplete. Contact your administrator.', code: 'PROFILE_NOT_CONFIGURED' } });
          }

          const { clinicId: finalClinicId, isImpersonating } = await applyImpersonation(
            req,
            payload.sub,
            resolvedUser.role,
            resolvedUser.clinic_id ?? null,
          );

          req.user = {
            id: payload.sub,
            clinic_id: finalClinicId,
            role: resolvedUser.role as AuthUser['role'],
            email: resolvedUser.email || '',
            isImpersonating,
          };
          if ((process.env.DATABASE_URL || isImpersonating) && finalClinicId) {
            const organizationId = await ensureCloudPosDirectory(req.user, resolvedUser.full_name);
            if (organizationId) {
              req.user.organization_id = organizationId;
              req.user.organizationId = organizationId;
            }
          }
          return userApiRateLimit(req, res, next);
        }
        // User deleted from DB — fall through to Supabase path or reject
      } catch (jwtErr) {
        if (jwtErr instanceof AppError) {
          return res.status(jwtErr.status).json({ error: jwtErr.message, code: jwtErr.code });
        }
        if (!(jwtErr instanceof jwt.JsonWebTokenError || jwtErr instanceof jwt.NotBeforeError)) return next(jwtErr);
        // Token is not a custom JWT — fall through to Supabase verification
      }
    }

    /* ─── Path 2: Supabase Auth token (legacy / backward compat) ─── */
    const { user: supabaseUser, error: authError } = await getSupabaseUser(token);

    if (authError || !supabaseUser) {
      logger.error('[auth middleware] Token verification failed', { message: authError?.message });
      if (authError && (authError.status === 0 || (authError.status || 0) >= 500 || authError.name === 'AuthRetryableFetchError')) {
        return res.status(503).json({ error: 'Sign-in verification is temporarily unavailable. Please retry.' });
      }
      return res.status(401).json({ error: 'Invalid token' });
    }


    const userId = supabaseUser.id;
    const email = supabaseUser.email || '';

    // Fetch additional user details (role, clinic_id) from our system's users table
    const { data: userRow, error } = await getUserProfile(userId);

    if (error && error.code !== 'PGRST116') return res.status(503).json({ error: 'Account verification is temporarily unavailable. Please retry.' });
    if (!userRow) {
      // Missing account setup is not evidence of an OWNER role. Registration must provision it.
      return res.status(403).json({ error: { message: 'Your account setup is incomplete. Contact your administrator.', code: 'PROFILE_NOT_CONFIGURED' } });
    }

    if (userRow.is_active === false || userRow.deleted_at) return res.status(403).json({ error: 'Your account is inactive. Contact your administrator.' });
    if (!userRow.role || !VALID_ROLES.has(userRow.role as Role)) {
      return res.status(403).json({ error: 'Your account role is not configured. Contact your administrator.' });
    }
    if (!userRow.clinic_id && userRow.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ error: { message: 'Your account setup is incomplete. Contact your administrator.', code: 'PROFILE_NOT_CONFIGURED' } });
    }

    const { clinicId: finalClinicId, isImpersonating } = await applyImpersonation(
      req,
      userId,
      userRow.role,
      userRow.clinic_id ?? null,
    );

    req.user = {
      id: userId,
      clinic_id: finalClinicId,
      role: userRow.role as AuthUser['role'],
      email: email,
      isImpersonating
    };

    const organizationId = await ensureCloudPosDirectory(req.user, userRow.full_name || supabaseUser.user_metadata?.full_name || undefined);
    if (organizationId) { req.user.organization_id = organizationId; req.user.organizationId = organizationId; }
    return userApiRateLimit(req, res, next);
  } catch (error) {
    if (error instanceof AppError) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    next(error);
  }
};
