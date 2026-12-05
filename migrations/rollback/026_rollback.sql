-- Rollback for 026_reconcile_roles_and_master_rls.sql
ALTER TABLE IF EXISTS public.clinic_users DROP CONSTRAINT IF EXISTS chk_clinic_users_role;
ALTER TABLE IF EXISTS public.user_organization_access DROP CONSTRAINT IF EXISTS chk_user_organization_access_role;
ALTER TABLE IF EXISTS public.user_store_access DROP CONSTRAINT IF EXISTS chk_user_store_access_role;
