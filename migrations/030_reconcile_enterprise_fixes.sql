-- ============================================================================
-- MIGRATION 030: RECONCILE ENTERPRISE SCHEMA CONSTRAINTS, INDEXES & TAX COLS
-- ============================================================================
-- 1. Add missing columns aligned with local-db.ts and enterprise services
--    (medicine_batches.is_recalled, stores.home_delivery_enabled, GST splits).
-- 2. Replace non-partial / NULL-unsafe unique constraints on inventory_alerts,
--    inventory_classifications, and document_sequences with partial/functional
--    unique indexes so soft-deleted rows and NULL scopes behave deterministically.

-- 1. Additive schema parity columns
ALTER TABLE medicine_batches
  ADD COLUMN IF NOT EXISTS is_recalled BOOLEAN DEFAULT false;

ALTER TABLE stores
  ADD COLUMN IF NOT EXISTS home_delivery_enabled BOOLEAN DEFAULT false;

ALTER TABLE sales
  ADD COLUMN IF NOT EXISTS cgst_amount NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sgst_amount NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS igst_amount NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS is_interstate BOOLEAN DEFAULT false,
  ADD COLUMN IF NOT EXISTS customer_gstin TEXT;

ALTER TABLE sale_items
  ADD COLUMN IF NOT EXISTS cgst_amount NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sgst_amount NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS igst_amount NUMERIC DEFAULT 0;

-- 2. Reconcile inventory_alerts.dedup_key uniqueness (per-org & active rows only)
DO $$
DECLARE
  con_name text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'inventory_alerts') THEN
    FOR con_name IN
      SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public'
        AND t.relname = 'inventory_alerts'
        AND c.contype = 'u'
        AND pg_get_constraintdef(c.oid) ILIKE '%dedup_key%'
    LOOP
      EXECUTE format('ALTER TABLE public.inventory_alerts DROP CONSTRAINT IF EXISTS %I', con_name);
    END LOOP;

    DROP INDEX IF EXISTS idx_inventory_alerts_dedup_active;
    IF NOT EXISTS (
      SELECT 1 FROM public.inventory_alerts
      WHERE deleted_at IS NULL AND dedup_key IS NOT NULL
      GROUP BY organization_id, dedup_key HAVING COUNT(*) > 1
    ) THEN
      CREATE UNIQUE INDEX idx_inventory_alerts_dedup_active
        ON public.inventory_alerts (organization_id, dedup_key)
        WHERE deleted_at IS NULL AND dedup_key IS NOT NULL;
    END IF;
  END IF;
END $$;

-- 3. Reconcile inventory_classifications uniqueness across NULL store/warehouse scopes
DO $$
DECLARE
  con_name text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'inventory_classifications') THEN
    FOR con_name IN
      SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public'
        AND t.relname = 'inventory_classifications'
        AND c.contype = 'u'
    LOOP
      EXECUTE format('ALTER TABLE public.inventory_classifications DROP CONSTRAINT IF EXISTS %I', con_name);
    END LOOP;

    IF NOT EXISTS (
      SELECT 1 FROM public.inventory_classifications
      WHERE deleted_at IS NULL
      GROUP BY
        organization_id,
        COALESCE(store_id, '00000000-0000-0000-0000-000000000000'::uuid),
        COALESCE(warehouse_id, '00000000-0000-0000-0000-000000000000'::uuid),
        medicine_id
      HAVING COUNT(*) > 1
    ) THEN
      CREATE UNIQUE INDEX IF NOT EXISTS idx_inv_class_unique_active
        ON public.inventory_classifications (
          organization_id,
          COALESCE(store_id, '00000000-0000-0000-0000-000000000000'::uuid),
          COALESCE(warehouse_id, '00000000-0000-0000-0000-000000000000'::uuid),
          medicine_id
        )
        WHERE deleted_at IS NULL;
    END IF;
  END IF;
END $$;

-- 4. Reconcile document_sequences uniqueness across NULL store_id / financial_year_id
DO $$
DECLARE
  con_name text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'document_sequences') THEN
    FOR con_name IN
      SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public'
        AND t.relname = 'document_sequences'
        AND c.contype = 'u'
        AND pg_get_constraintdef(c.oid) ILIKE '%document_type%'
    LOOP
      EXECUTE format('ALTER TABLE public.document_sequences DROP CONSTRAINT IF EXISTS %I', con_name);
    END LOOP;

    IF NOT EXISTS (
      SELECT 1 FROM public.document_sequences
      WHERE deleted_at IS NULL
      GROUP BY
        organization_id,
        COALESCE(store_id, '00000000-0000-0000-0000-000000000000'::uuid),
        document_type,
        COALESCE(financial_year_id, '00000000-0000-0000-0000-000000000000'::uuid)
      HAVING COUNT(*) > 1
    ) THEN
      CREATE UNIQUE INDEX IF NOT EXISTS idx_document_sequences_unique_active
        ON public.document_sequences (
          organization_id,
          COALESCE(store_id, '00000000-0000-0000-0000-000000000000'::uuid),
          document_type,
          COALESCE(financial_year_id, '00000000-0000-0000-0000-000000000000'::uuid)
        )
        WHERE deleted_at IS NULL;
    END IF;
  END IF;
END $$;
