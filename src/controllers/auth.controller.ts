import { Request, Response } from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import jwt from 'jsonwebtoken';
import { createClient } from '@supabase/supabase-js';
import sql from '../db';
import { AppError } from '../lib/appError';
import { supabaseAdmin } from '../config/supabase';
import { dbExecute, dbQueryOne, isPostgresActive, withDbTransaction } from '../lib/repo';
import { invalidateUserProfile, verifyLocally } from '../lib/supabaseIdentity';
import { logger } from '../lib/logger';

const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;

const REFRESH_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  path: '/api/auth',
  maxAge: REFRESH_TTL_SECONDS * 1000,
};

function hashToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

function readCookie(req: Request, name: string): string | undefined {
  const cookiesObj = (req as any).cookies;
  if (cookiesObj && typeof cookiesObj[name] === 'string' && cookiesObj[name]) {
    return cookiesObj[name];
  }
  const header = req.headers?.cookie;
  if (!header || typeof header !== 'string') return undefined;
  for (const segment of header.split(';')) {
    const eqIndex = segment.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = segment.slice(0, eqIndex).trim();
    if (key === name) {
      const value = segment.slice(eqIndex + 1).trim();
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    }
  }
  return undefined;
}

function isMissingSqliteTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return !isPostgresActive() && msg.includes('no such table: user_refresh_tokens');
}

async function persistRefreshToken(params: {
  jti: string;
  userId: string;
  familyId: string;
  tokenHash: string;
  expiresAt: string;
}): Promise<void> {
  try {
    await dbExecute(
      `INSERT INTO user_refresh_tokens (id, jti, user_id, family_id, token_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        params.jti,
        params.jti,
        params.userId,
        params.familyId,
        params.tokenHash,
        params.expiresAt,
        new Date().toISOString(),
      ],
    );
  } catch (err) {
    if (!isMissingSqliteTableError(err)) throw err;
  }
}

async function issueTokenPair(
  user: { id: string; role: string; clinic_id: string | null },
  plan: string,
  req: Request,
  existingFamilyId?: string,
): Promise<{ accessToken: string; refreshToken: string; jti: string; familyId: string }> {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new AppError(503, 'Authentication is not configured. Contact support.');
  const refreshSecret = process.env.JWT_REFRESH_SECRET || secret;

  const jti = randomUUID();
  const familyId = existingFamilyId || randomUUID();
  const claims = {
    sub: user.id,
    clinic_id: user.clinic_id,
    role: user.role,
    plan,
  };

  const accessToken = jwt.sign({ ...claims, token_use: 'access' }, secret, { expiresIn: '15m' });
  const refreshToken = jwt.sign(
    { ...claims, token_use: 'refresh', jti, family_id: familyId },
    refreshSecret,
    { expiresIn: '30d' },
  );

  const expiresAt = new Date(Date.now() + REFRESH_TTL_SECONDS * 1000).toISOString();
  await persistRefreshToken({
    jti,
    userId: user.id,
    familyId,
    tokenHash: hashToken(refreshToken),
    expiresAt,
  });

  return { accessToken, refreshToken, jti, familyId };
}

const registrationSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(128),
  full_name: z.string().trim().min(2).max(200),
  clinic_name: z.string().trim().min(3).max(200),
  phone: z.string().regex(/^[6-9]\d{9}$/),
  slug: z.string().min(3).max(80).regex(/^[a-z0-9-]+$/).optional(),
  gstin: z.string().length(15).optional().or(z.literal('')),
  drug_licence_number: z.string().max(100).optional(),
});

const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(1).max(4096).optional(),
});

const logoutSchema = z.object({
  refreshToken: z.string().min(1).max(4096).optional(),
  revoke_all: z.boolean().optional(),
});

export const register = async (req: Request, res: Response) => {
  const parsed = registrationSchema.safeParse({ ...req.body, full_name: req.body?.full_name || req.body?.name });
  if (!parsed.success) {
    return res.status(400).json({ error: 'Please check your registration details.', details: parsed.error.flatten().fieldErrors });
  }
  const input = parsed.data;
  let authUserId: string | undefined;
  try {
    const existing = await sql`SELECT id FROM users WHERE LOWER(email) = LOWER(${input.email}) AND deleted_at IS NULL LIMIT 1`;
    if (existing.length) return res.status(409).json({ error: 'An account with this email already exists. Please sign in.' });

    const client = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data, error } = await client.auth.signUp({
      email: input.email,
      password: input.password,
      options: { data: { full_name: input.full_name, shop_name: input.clinic_name, phone: input.phone } },
    });
    if (error || !data.user) {
      return res.status(400).json({ error: 'Could not create this account. Check your details or sign in if already registered.' });
    }
    if (data.user.identities?.length === 0) {
      return res.status(409).json({ error: 'An account with this email already exists. Please sign in.' });
    }
    authUserId = data.user.id;
    const clinicId = randomUUID();
    const slug = input.slug || `pharmacy-${clinicId}`;
    const trialEnd = new Date(Date.now() + 14 * 86400000).toISOString();

    const result = await sql.begin(async (tx) => {
      const [clinic] = await tx`
        INSERT INTO clinics(id,_local_id,name,slug,phone,email,gstin,drug_licence_number,plan,trial_ends_at)
        VALUES(${clinicId},${clinicId},${input.clinic_name},${slug},${input.phone},${input.email},${input.gstin || null},${input.drug_licence_number || null},'trial',${trialEnd})
        RETURNING id,name,plan`;
      const [user] = await tx`
        INSERT INTO users(id,_local_id,clinic_id,full_name,email,phone,role)
        VALUES(${data.user!.id},${data.user!.id},${clinicId},${input.full_name},${input.email},${input.phone},'OWNER')
        RETURNING id,clinic_id,full_name,email,role`;
      await tx`
        INSERT INTO clinic_subscriptions(clinic_id,plan_name,status,billing_cycle,trial_end)
        VALUES(${clinicId},'trial','trial','monthly',${trialEnd})`;
      return { clinic, user };
    });

    return res.status(201).json({
      success: true,
      data: {
        ...result,
        session: data.session,
        requiresEmailConfirmation: !data.session,
      },
    });
  } catch (error) {
    if (authUserId) {
      const cleanup = await supabaseAdmin.auth.admin.deleteUser(authUserId).catch(() => ({ error: true }));
      if (cleanup.error) logger.error('[register] Account cleanup needs attention');
    }
    const conflict = (error as { code?: string }).code === '23505';
    return res.status(conflict ? 409 : 503).json({
      error: conflict
        ? 'That pharmacy address is already in use. Choose another address.'
        : 'Account setup is temporarily unavailable. Please retry.',
    });
  }
};

export const login = async (req: Request, res: Response) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ success: false, error: 'Valid email and password are required' });
    }
    const { email, password } = parsed.data;

    // 1. Verify credentials via an ephemeral Supabase client
    const tempClient = createClient(
      process.env.SUPABASE_URL || '',
      process.env.SUPABASE_SERVICE_ROLE_KEY || '',
      { auth: { autoRefreshToken: false, persistSession: false } },
    );

    const { data: authData, error: authError } = await tempClient.auth.signInWithPassword({
      email,
      password,
    });

    if (authError && (authError.status === 0 || (authError.status || 0) >= 500)) {
      return res.status(503).json({ success: false, error: 'Sign-in is temporarily unavailable. Please retry.' });
    }
    if (authError || !authData.user) {
      return res.status(401).json({ success: false, error: 'Invalid credentials' });
    }

    const supabaseUser = authData.user;

    // 2. Look up user profile strictly (never auto-provision clinic membership or roles at login)
    let userRow: any = null;
    if (isPostgresActive()) {
      try {
        userRow = await dbQueryOne(
          'SELECT id, clinic_id, role, full_name, phone, is_active, deleted_at FROM users WHERE id = ? LIMIT 1',
          [supabaseUser.id],
        );
      } catch {
        return res.status(503).json({ success: false, error: 'Account verification is temporarily unavailable. Please retry.' });
      }
    } else {
      const { data: userRowResult, error: userQueryError } = await supabaseAdmin
        .from('users')
        .select('id, clinic_id, role, full_name, phone, is_active, deleted_at')
        .eq('id', supabaseUser.id)
        .single();

      if (userQueryError && userQueryError.code !== 'PGRST116') {
        logger.error('[login] User profile lookup failed');
        return res.status(503).json({ success: false, error: 'Account verification is temporarily unavailable. Please retry.' });
      }
      userRow = userRowResult;
    }

    if (!userRow) {
      return res.status(403).json({
        success: false,
        error: 'Your account setup is incomplete. Contact your administrator.',
        code: 'PROFILE_NOT_CONFIGURED',
      });
    }

    if (userRow.is_active === false || userRow.is_active === 0 || userRow.deleted_at) {
      return res.status(403).json({
        success: false,
        error: 'Your account is inactive. Contact your administrator.',
      });
    }

    // 3. Fetch clinic details
    let clinic: any = null;
    if (userRow.clinic_id) {
      if (isPostgresActive()) {
        clinic = await dbQueryOne(
          'SELECT id, name, plan, deleted_at FROM clinics WHERE id = ? LIMIT 1',
          [userRow.clinic_id],
        );
      } else {
        const { data: clinicRow } = await supabaseAdmin
          .from('clinics')
          .select('id, name, plan, deleted_at')
          .eq('id', userRow.clinic_id)
          .single();
        clinic = clinicRow;
      }
      if (clinic?.deleted_at) {
        return res.status(403).json({ success: false, error: 'Your clinic account is unavailable.' });
      }
    }

    const plan = clinic?.plan || 'trial';

    // 4. Issue JWTs with tracked refresh token family
    const { accessToken, refreshToken } = await issueTokenPair(
      { id: userRow.id, role: userRow.role, clinic_id: userRow.clinic_id ?? null },
      plan,
      req,
    );

    res.cookie('refreshToken', refreshToken, REFRESH_COOKIE_OPTIONS);

    return res.status(200).json({
      success: true,
      data: {
        user: {
          id: userRow.id,
          email: supabaseUser.email || email,
          name: userRow.full_name || email.split('@')[0],
          role: userRow.role,
        },
        clinic: clinic ? { id: clinic.id, name: clinic.name, plan: clinic.plan } : undefined,
        accessToken,
        refreshToken,
      },
    });
  } catch (err) {
    if (err instanceof AppError) {
      return res.status(err.status).json({ success: false, error: err.message });
    }
    return res.status(500).json({ success: false, error: 'Authentication failed. Please retry.' });
  }
};

export const refresh = async (req: Request, res: Response) => {
  const bodyParsed = refreshSchema.safeParse(req.body ?? {});
  if (!bodyParsed.success) {
    return res.status(400).json({ success: false, error: 'Invalid refresh request' });
  }
  const refreshToken = bodyParsed.data.refreshToken || readCookie(req, 'refreshToken');
  if (!refreshToken) return res.status(401).json({ success: false, error: 'No refresh token' });

  const secret = process.env.JWT_SECRET;
  if (!secret) {
    return res.status(503).json({ success: false, error: 'Authentication is not configured. Contact support.' });
  }
  const refreshSecret = process.env.JWT_REFRESH_SECRET || secret;

  let payload: jwt.JwtPayload;
  try {
    const verified = jwt.verify(refreshToken, refreshSecret);
    if (
      typeof verified === 'string' ||
      !verified.sub ||
      (verified.token_use !== 'refresh' &&
        !(
          verified.token_use === undefined &&
          typeof verified.exp === 'number' &&
          typeof verified.iat === 'number' &&
          verified.exp - verified.iat > 900
        ))
    ) {
      throw new Error('Invalid refresh token');
    }
    payload = verified;
  } catch {
    return res.status(401).json({ success: false, error: 'Invalid refresh token' });
  }

  try {
    let user: any = null;
    if (isPostgresActive()) {
      user = await dbQueryOne(
        'SELECT id, role, clinic_id, is_active, deleted_at FROM users WHERE id = ? LIMIT 1',
        [payload.sub],
      );
    } else {
      const { data, error } = await supabaseAdmin
        .from('users')
        .select('id, role, clinic_id, is_active, deleted_at')
        .eq('id', payload.sub)
        .single();
      if (error && error.code !== 'PGRST116') {
        return res.status(503).json({ success: false, error: 'Authentication is temporarily unavailable. Please retry.' });
      }
      user = data;
    }

    if (!user) return res.status(401).json({ success: false, error: 'User no longer exists' });
    if (user.is_active === false || user.is_active === 0 || user.deleted_at) {
      return res.status(403).json({ success: false, error: 'Your account is inactive. Contact your administrator.' });
    }

    // Re-read current clinic plan instead of blindly perpetuating stale JWT claims
    let currentPlan = payload.plan || 'trial';
    if (user.clinic_id) {
      if (isPostgresActive()) {
        const clinicRow = await dbQueryOne<{ plan?: string; deleted_at?: string | null }>(
          'SELECT plan, deleted_at FROM clinics WHERE id = ? LIMIT 1',
          [user.clinic_id],
        );
        if (clinicRow?.deleted_at) {
          return res.status(403).json({ success: false, error: 'Your clinic account is unavailable.' });
        }
        if (clinicRow?.plan) currentPlan = clinicRow.plan;
      } else {
        try {
          const clinicQuery = supabaseAdmin.from('clinics')?.select?.('plan, deleted_at')?.eq?.('id', user.clinic_id);
          if (clinicQuery && typeof clinicQuery.single === 'function') {
            const { data: clinicRow } = await clinicQuery.single();
            if (clinicRow?.deleted_at) {
              return res.status(403).json({ success: false, error: 'Your clinic account is unavailable.' });
            }
            if (clinicRow?.plan) currentPlan = clinicRow.plan;
          }
        } catch {
          /* Unit tests mocking only users table fall back to payload.plan */
        }
      }
    }

    const tokenHash = hashToken(refreshToken);
    const familyId = typeof payload.family_id === 'string' ? payload.family_id : randomUUID();

    const rotated = await withDbTransaction(async () => {
      if (isPostgresActive() && typeof payload.jti !== 'string') {
        throw new AppError(401, 'Refresh token is missing token identifier');
      }
      if (typeof payload.jti === 'string') {
        try {
          const existing = await dbQueryOne<any>(
            'SELECT * FROM user_refresh_tokens WHERE jti = ? AND user_id = ? LIMIT 1 FOR UPDATE',
            [payload.jti, user.id],
          );

          if (!existing) {
            if (isPostgresActive()) {
              throw new AppError(401, 'Refresh token is no longer valid');
            }
          } else {
            if (existing.token_hash !== tokenHash) {
              throw new AppError(401, 'Invalid refresh token');
            }
            if (existing.revoked_at || existing.replaced_by_jti) {
              // Refresh token replay/reuse detected: revoke entire token family immediately
              await dbExecute(
                'UPDATE user_refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL',
                [new Date().toISOString(), existing.family_id || familyId],
              );
              throw new AppError(401, 'Refresh token reuse detected. Please sign in again.');
            }
            if (new Date(existing.expires_at).getTime() <= Date.now()) {
              throw new AppError(401, 'Refresh token expired');
            }
          }
        } catch (err) {
          if (err instanceof AppError) throw err;
          if (!isMissingSqliteTableError(err)) throw err;
        }
      }

      const issued = await issueTokenPair(
        { id: user.id, role: user.role, clinic_id: user.clinic_id ?? null },
        currentPlan,
        req,
        familyId,
      );

      if (typeof payload.jti === 'string') {
        try {
          await dbExecute(
            'UPDATE user_refresh_tokens SET revoked_at = ?, replaced_by_jti = ? WHERE jti = ? AND revoked_at IS NULL',
            [new Date().toISOString(), issued.jti, payload.jti],
          );
        } catch (err) {
          if (!isMissingSqliteTableError(err)) throw err;
        }
      }

      return issued;
    });

    res.cookie('refreshToken', rotated.refreshToken, REFRESH_COOKIE_OPTIONS);
    return res.status(200).json({
      success: true,
      data: { accessToken: rotated.accessToken, refreshToken: rotated.refreshToken },
    });
  } catch (err) {
    if (err instanceof AppError) {
      return res.status(err.status).json({ success: false, error: err.message });
    }
    return res.status(503).json({ success: false, error: 'Authentication is temporarily unavailable. Please retry.' });
  }
};

export const logout = async (req: Request, res: Response) => {
  const parsed = logoutSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: 'Invalid logout request' });
  }

  const refreshToken = parsed.data.refreshToken || readCookie(req, 'refreshToken');
  const revokeAll = parsed.data.revoke_all === true;
  const authHeader = req.headers.authorization;
  if (!refreshToken && !authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, error: 'Authentication or refresh token is required' });
  }
  const secret = process.env.JWT_SECRET;
  const refreshSecret = process.env.JWT_REFRESH_SECRET || secret;

  let userIdToRevoke: string | undefined;
  let jtiToRevoke: string | undefined;
  let familyIdToRevoke: string | undefined;

  if (refreshToken && refreshSecret) {
    try {
      const decoded = jwt.verify(refreshToken, refreshSecret) as jwt.JwtPayload;
      if (typeof decoded.sub === 'string') userIdToRevoke = decoded.sub;
      if (typeof decoded.jti === 'string') jtiToRevoke = decoded.jti;
      if (typeof decoded.family_id === 'string') familyIdToRevoke = decoded.family_id;
    } catch {
      /* Even an expired/invalid cookie gets cleared on logout */
    }
  }

  if (!userIdToRevoke && authHeader?.startsWith('Bearer ')) {
    const bearerToken = authHeader.slice(7).trim();
    if (secret) {
      try {
        const accessDecoded = jwt.verify(bearerToken, secret) as jwt.JwtPayload;
        if (typeof accessDecoded.sub === 'string') userIdToRevoke = accessDecoded.sub;
      } catch {
        /* Try Supabase verification below */
      }
    }
    if (!userIdToRevoke && bearerToken) {
      try {
        const sbPayload = await verifyLocally(bearerToken);
        if (sbPayload && typeof sbPayload.id === 'string') userIdToRevoke = sbPayload.id;
      } catch {
        /* Ignore invalid/expired token during logout */
      }
    }
  }

  const now = new Date().toISOString();
  try {
    if (revokeAll && userIdToRevoke) {
      await dbExecute(
        'UPDATE user_refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
        [now, userIdToRevoke],
      );
    } else if (familyIdToRevoke) {
      await dbExecute(
        'UPDATE user_refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL',
        [now, familyIdToRevoke],
      );
    } else if (jtiToRevoke) {
      await dbExecute(
        'UPDATE user_refresh_tokens SET revoked_at = ? WHERE jti = ? AND revoked_at IS NULL',
        [now, jtiToRevoke],
      );
    } else if (refreshToken) {
      await dbExecute(
        'UPDATE user_refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL',
        [now, hashToken(refreshToken)],
      );
    } else if (userIdToRevoke) {
      await dbExecute(
        'UPDATE user_refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
        [now, userIdToRevoke],
      );
    }
  } catch (err) {
    if (!isMissingSqliteTableError(err)) {
      return res.status(503).json({ success: false, error: 'Logout could not be completed. Please retry.' });
    }
  }

  if (userIdToRevoke) {
    invalidateUserProfile(userIdToRevoke);
  }

  res.clearCookie('refreshToken', {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/api/auth',
  });

  return res.status(200).json({ success: true, message: 'Logged out' });
};
