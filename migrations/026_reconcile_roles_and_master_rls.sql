-- ============================================================================
-- MIGRATION 026: RECONCILE ROLE CONSTRAINTS, MEDICINE_MASTER RLS & DAILY VIEW
-- ============================================================================
-- 1. Align clinic_users, user_organization_access, and user_store_access role
--    CHECK constraints with the canonical Role enum (preventing 23514 on OWNER/ADMIN).
-- 2. Re-enable Row Level Security on medicine_master (in case phase_789_features
--    ran after 022_api_data_rls.sql in an already-migrated environment).
-- 3. Ensure daily_sales_summary uses Asia/Kolkata and excludes soft-deleted sales.

DO $$
DECLARE
  tbl text;
  con_name text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['clinic_users', 'user_organization_access', 'user_store_access'] LOOP
    IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = tbl) THEN
      FOR con_name IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
          AND t.relname = tbl
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) ILIKE '%role%'
      LOOP
        EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT IF EXISTS %I', tbl, con_name);
      END LOOP;

      EXECUTE format(
        'ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (role IN (''SUPER_ADMIN'',''OWNER'',''ADMIN'',''ORG_ADMIN'',''HQ_PROCUREMENT'',''REGIONAL_MANAGER'',''STORE_MANAGER'',''PHARMACIST'',''CASHIER'',''DOCTOR'',''STAFF'',''VIEWER''))',
        tbl,
        'chk_' || tbl || '_role'
      );
    END IF;
  END LOOP;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'medicine_master') THEN
    ALTER TABLE public.medicine_master ENABLE ROW LEVEL SECURITY;
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_matviews WHERE schemaname = 'public' AND matviewname = 'daily_sales_summary') THEN
    DROP MATERIALIZED VIEW daily_sales_summary;
    CREATE MATERIALIZED VIEW daily_sales_summary AS
    SELECT
      s.clinic_id,
      (COALESCE(s.sale_date, s.created_at) AT TIME ZONE 'Asia/Kolkata')::date AS sale_day,
      COUNT(*) FILTER (WHERE COALESCE(s.is_return, false) = false) AS bill_count,
      COALESCE(SUM(CASE WHEN COALESCE(s.is_return, false) THEN -ABS(s.net_amount) ELSE s.net_amount END), 0) AS revenue,
      COALESCE(SUM(CASE WHEN COALESCE(s.is_return, false) THEN -ABS(s.gst_amount) ELSE s.gst_amount END), 0) AS gst_total,
      COALESCE(AVG(CASE WHEN COALESCE(s.is_return, false) = false THEN s.net_amount END), 0) AS avg_basket,
      COUNT(DISTINCT s.customer_id) FILTER (WHERE COALESCE(s.is_return, false) = false) AS unique_customers
    FROM sales s
    WHERE s.deleted_at IS NULL
    GROUP BY s.clinic_id, (COALESCE(s.sale_date, s.created_at) AT TIME ZONE 'Asia/Kolkata')::date
    WITH DATA;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_daily_sales_summary_pk
      ON daily_sales_summary(clinic_id, sale_day);
  END IF;
END $$;
