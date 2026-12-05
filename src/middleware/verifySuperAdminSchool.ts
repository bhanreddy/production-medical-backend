import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { Request, Response, NextFunction } from 'express';

declare global {
  namespace Express {
    interface Request {
      /** Set by verifySuperAdminSchoolMiddleware (school / ops Supabase auth). */
      superAdmin?: { id: string; email: string };
    }
  }
}

let schoolAnon: SupabaseClient | null = null;
let schoolAdmin: SupabaseClient | null = null;

function getSchoolClients(): { anon: SupabaseClient; admin: SupabaseClient } | null {
  const url = process.env.SCHOOL_OPS_SUPABASE_URL?.trim();
  const anonKey = process.env.SCHOOL_OPS_SUPABASE_ANON_KEY?.trim();
  const serviceKey = process.env.SCHOOL_OPS_SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !anonKey || !serviceKey) {
    return null;
  }
  if (!schoolAnon || !schoolAdmin) {
    const opts = { auth: { persistSession: false, autoRefreshToken: false } };
    schoolAnon = createClient(url, anonKey, opts);
    schoolAdmin = createClient(url, serviceKey, opts);
  }
  return { anon: schoolAnon, admin: schoolAdmin };
}

/** Bearer = school Supabase JWT; user must be active super_admin or founder. */
export const verifySuperAdminSchoolMiddleware = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Missing or invalid authorization header' });
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      return res.status(401).json({ error: 'Malformed authorization header' });
    }

    const clients = getSchoolClients();
    if (!clients) {
      return res.status(503).json({
        error: 'Super-admin auth is not configured (set SCHOOL_OPS_SUPABASE_URL, SCHOOL_OPS_SUPABASE_ANON_KEY, SCHOOL_OPS_SUPABASE_SERVICE_ROLE_KEY).',
      });
    }

    const { data: { user }, error } = await clients.anon.auth.getUser(token);
    if (error && (error.status === 0 || (error.status || 0) >= 500)) {
      return res.status(503).json({ error: 'Authentication provider unavailable. Please retry.' });
    }
    if (error || !user) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    // Lookup cleanly via structured column filters (no raw string interpolation into .or())
    const { data: saById, error: saIdErr } = await clients.admin
      .from('super_admins')
      .select('id, is_active, email')
      .eq('id', user.id)
      .maybeSingle();
    if (saIdErr && saIdErr.code !== 'PGRST116') {
      return res.status(503).json({ error: 'Verification service temporarily unavailable' });
    }

    let superAdminRow = saById;
    if (!superAdminRow && user.email) {
      const { data: saByEmail, error: saEmailErr } = await clients.admin
        .from('super_admins')
        .select('id, is_active, email')
        .ilike('email', user.email)
        .maybeSingle();
      if (saEmailErr && saEmailErr.code !== 'PGRST116') {
        return res.status(503).json({ error: 'Verification service temporarily unavailable' });
      }
      superAdminRow = saByEmail;
    }

    const { data: fById, error: fIdErr } = await clients.admin
      .from('founders')
      .select('id, user_id, is_active, email')
      .eq('user_id', user.id)
      .maybeSingle();
    if (fIdErr && fIdErr.code !== 'PGRST116') {
      return res.status(503).json({ error: 'Verification service temporarily unavailable' });
    }

    let founderRow = fById;
    if (!founderRow && user.email) {
      const { data: fByEmail, error: fEmailErr } = await clients.admin
        .from('founders')
        .select('id, user_id, is_active, email')
        .ilike('email', user.email)
        .maybeSingle();
      if (fEmailErr && fEmailErr.code !== 'PGRST116') {
        return res.status(503).json({ error: 'Verification service temporarily unavailable' });
      }
      founderRow = fByEmail;
    }

    const isSuperAdminOK = Boolean(superAdminRow && superAdminRow.is_active === true);
    const isFounderOK = Boolean(founderRow && founderRow.is_active === true);

    if (!isSuperAdminOK && !isFounderOK) {
      return res.status(403).json({ error: 'Access denied. Account is deactivated or not found.' });
    }

    const activeRow = isSuperAdminOK ? superAdminRow : founderRow;
    req.superAdmin = { id: user.id, email: activeRow!.email || user.email || '' };
    next();
  } catch (err) {
    console.error('[verifySuperAdminSchool] verification error:', err instanceof Error ? err.message : err);
    return res.status(503).json({ error: 'Authentication verification temporarily unavailable' });
  }
};
