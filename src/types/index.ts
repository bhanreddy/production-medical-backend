export type Role =
  | 'SUPER_ADMIN'
  | 'OWNER'
  | 'ADMIN'
  | 'HQ_PROCUREMENT'
  | 'REGIONAL_MANAGER'
  | 'STORE_MANAGER'
  | 'PHARMACIST'
  | 'CASHIER'
  | 'DOCTOR'
  | 'STAFF'
  | 'VIEWER';
export type Plan = 'trial' | 'basic' | 'pro' | 'custom';

export interface AuthUser {
  id: string;           // Supabase auth.uid()
  clinic_id: string | null;    // Resolved from users table, null if SUPER_ADMIN and not impersonating
  role: Role;
  email: string;
  isImpersonating?: boolean;
  organization_id?: string;
  organizationId?: string;
  plan?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

