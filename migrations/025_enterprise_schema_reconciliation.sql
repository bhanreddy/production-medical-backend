-- ============================================================================
-- MIGRATION 025: ENTERPRISE POSTGRES SCHEMA RECONCILIATION & INTEGRITY
-- ============================================================================
-- Reconciles missing columns, constraints, and indexes across enterprise modules
-- so all services run natively on PostgreSQL without SQLite checkpoint blobs.

-- 1. Reconcile procurement & payable columns
ALTER TABLE debit_notes
  ADD COLUMN IF NOT EXISTS issued_at TIMESTAMPTZ DEFAULT now(),
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

ALTER TABLE goods_receipts
  ADD COLUMN IF NOT EXISTS notes TEXT,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

ALTER TABLE procurement_policies
  ADD COLUMN IF NOT EXISTS store_manager_approval_limit_paise BIGINT DEFAULT 2500000,
  ADD COLUMN IF NOT EXISTS regional_manager_approval_limit_paise BIGINT DEFAULT 10000000,
  ADD COLUMN IF NOT EXISTS enforce_maker_checker BOOLEAN DEFAULT true,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

ALTER TABLE transfer_policies
  ADD COLUMN IF NOT EXISTS store_manager_approval_limit_paise BIGINT DEFAULT 2500000,
  ADD COLUMN IF NOT EXISTS regional_manager_approval_limit_paise BIGINT DEFAULT 10000000,
  ADD COLUMN IF NOT EXISTS enforce_maker_checker BOOLEAN DEFAULT true,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

ALTER TABLE purchase_invoices
  ADD COLUMN IF NOT EXISTS match_status TEXT DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'DRAFT',
  ADD COLUMN IF NOT EXISTS notes TEXT,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

ALTER TABLE purchase_orders
  ADD COLUMN IF NOT EXISTS organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS store_id UUID REFERENCES stores(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS warehouse_id UUID REFERENCES warehouses(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS requisition_id UUID,
  ADD COLUMN IF NOT EXISTS subtotal NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS discount NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS gst_amount NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_amount NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS subtotal_paise BIGINT DEFAULT 0,
  ADD COLUMN IF NOT EXISTS discount_paise BIGINT DEFAULT 0,
  ADD COLUMN IF NOT EXISTS gst_paise BIGINT DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_paise BIGINT DEFAULT 0,
  ADD COLUMN IF NOT EXISTS expected_delivery_date DATE,
  ADD COLUMN IF NOT EXISTS version INTEGER DEFAULT 1,
  ADD COLUMN IF NOT EXISTS created_by UUID,
  ADD COLUMN IF NOT EXISTS approved_by UUID,
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();

ALTER TABLE purchase_requisitions
  ADD COLUMN IF NOT EXISTS requested_by UUID,
  ADD COLUMN IF NOT EXISTS required_by_date DATE,
  ADD COLUMN IF NOT EXISTS notes TEXT,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

ALTER TABLE purchase_requisition_items
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now(),
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

ALTER TABLE purchase_returns
  ADD COLUMN IF NOT EXISTS organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS store_id UUID REFERENCES stores(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS warehouse_id UUID REFERENCES warehouses(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS return_number TEXT,
  ADD COLUMN IF NOT EXISTS grn_id UUID,
  ADD COLUMN IF NOT EXISTS invoice_id UUID,
  ADD COLUMN IF NOT EXISTS reason TEXT,
  ADD COLUMN IF NOT EXISTS total_value_paise BIGINT DEFAULT 0,
  ADD COLUMN IF NOT EXISTS gst_paise BIGINT DEFAULT 0,
  ADD COLUMN IF NOT EXISTS debit_note_id UUID,
  ADD COLUMN IF NOT EXISTS created_by UUID,
  ADD COLUMN IF NOT EXISTS approved_by UUID,
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS posted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS notes TEXT;

ALTER TABLE supplier_payable_ledger
  ADD COLUMN IF NOT EXISTS reference_id UUID,
  ADD COLUMN IF NOT EXISTS credit_paise BIGINT DEFAULT 0,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

ALTER TABLE supplier_payments
  ADD COLUMN IF NOT EXISTS reference_number TEXT,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

ALTER TABLE supplier_price_history
  ADD COLUMN IF NOT EXISTS reference_id UUID,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

ALTER TABLE supplier_quotations
  ADD COLUMN IF NOT EXISTS notes TEXT,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

-- 2. Reconcile refill_reminders for name-only reminders
ALTER TABLE refill_reminders
  ADD COLUMN IF NOT EXISTS medicine_name TEXT;
DO $$
BEGIN
  ALTER TABLE refill_reminders ALTER COLUMN medicine_id DROP NOT NULL;
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

-- 3. Reconcile stock_ledger for multi-store/warehouse/OMS/transfer/reconciliation writes
ALTER TABLE stock_ledger
  ADD COLUMN IF NOT EXISTS location_type TEXT,
  ADD COLUMN IF NOT EXISTS unit_cost_paise BIGINT,
  ADD COLUMN IF NOT EXISTS cost_per_unit NUMERIC,
  ADD COLUMN IF NOT EXISTS reference_type TEXT,
  ADD COLUMN IF NOT EXISTS created_by UUID;

DO $$
BEGIN
  ALTER TABLE stock_ledger ALTER COLUMN clinic_id DROP NOT NULL;
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE stock_ledger DROP CONSTRAINT IF EXISTS stock_ledger_movement_type_check;
  ALTER TABLE stock_ledger ADD CONSTRAINT stock_ledger_movement_type_check CHECK (
    movement_type IN (
      'OPENING_STOCK',
      'SALE',
      'SALE_RETURN',
      'PURCHASE_RECEIPT',
      'PURCHASE_RETURN',
      'GRN_RECEIPT',
      'TRANSFER_OUT',
      'TRANSFER_IN',
      'TRANSFER_RESERVE',
      'TRANSFER_RESERVATION_RELEASE',
      'TRANSFER_DAMAGE',
      'TRANSFER_DAMAGE_WRITEOFF',
      'TRANSFER_SHORTAGE',
      'TRANSFER_SHORTAGE_REVERSAL',
      'TRANSFER_SHORTAGE_WRITEOFF',
      'TRANSFER_EXCESS_ADJUSTMENT',
      'TRANSFER_VARIANCE_ADJUSTMENT',
      'RETURN_TRANSFER_OUT',
      'RETURN_TRANSFER_IN',
      'ADJUSTMENT',
      'ADJUSTMENT_PLUS',
      'ADJUSTMENT_MINUS',
      'DAMAGE',
      'EXPIRY',
      'DISPOSAL',
      'RECALL',
      'STOCKTAKE_CORRECTION',
      'RECONCILIATION_CORRECTION',
      'RESERVATION',
      'RESERVATION_RELEASE',
      'WAREHOUSE_RECEIPT',
      'WAREHOUSE_DISPATCH'
    )
  );
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

-- 4. Ensure deleted_at exists across all soft-deletable enterprise tables
DO $$
DECLARE
  t TEXT;
  enterprise_tables TEXT[] := ARRAY[
    'stocktake_sessions', 'stocktake_items', 'stocktake_counts',
    'product_recalls', 'recall_tasks', 'inventory_reservations',
    'inventory_alerts', 'stockout_events', 'inventory_classifications',
    'procurement_policies', 'purchase_requisitions', 'purchase_requisition_items',
    'supplier_products', 'supplier_price_history', 'supplier_quotations',
    'supplier_quotation_items', 'purchase_order_items', 'purchase_order_versions',
    'purchase_order_requisition_links', 'goods_receipts', 'goods_receipt_items',
    'purchase_invoices', 'purchase_invoice_items', 'purchase_match_results',
    'supplier_payable_ledger', 'supplier_payments', 'supplier_payment_allocations',
    'debit_notes', 'transfer_policies', 'warehouse_bins', 'inventory_bin_positions',
    'stock_transfers', 'stock_transfer_items', 'stock_transfer_batch_allocations',
    'transfer_packages', 'transfer_package_items', 'transfer_receipts',
    'transfer_receipt_items', 'transfer_variances', 'transfer_events',
    'customer_addresses', 'orders', 'order_items', 'order_address_snapshots',
    'order_commercial_snapshots', 'order_fulfilments', 'order_fulfilment_items',
    'order_packages', 'order_package_items', 'order_substitutions',
    'order_refunds', 'order_events', 'order_transfer_links',
    'payment_transactions', 'sale_batch_allocations', 'parked_sales',
    'supervisor_authorizations', 'price_books', 'price_book_scopes',
    'price_book_items', 'customer_groups', 'customer_group_members',
    'customer_memberships', 'promotions', 'promotion_targets',
    'promotion_rewards', 'promotion_applications', 'coupons',
    'coupon_redemptions', 'loyalty_programs', 'loyalty_accounts',
    'loyalty_transactions', 'supplier_schemes', 'sale_commercial_snapshots',
    'doctors', 'prescriptions', 'prescription_items', 'dispensing_events',
    'patient_allergies', 'safety_warning_events', 'substitution_events'
  ];
BEGIN
  FOREACH t IN ARRAY enterprise_tables LOOP
    IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = t) THEN
      EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ', t);
      EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS _local_id TEXT', t);
      EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now()', t);
    END IF;
  END LOOP;
END $$;

-- 5. Safe integrity constraints & unique indexes (non-destructive if duplicates absent)
CREATE UNIQUE INDEX IF NOT EXISTS idx_subscription_invoices_payment_id_unique
  ON subscription_invoices(razorpay_payment_id)
  WHERE razorpay_payment_id IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM device_tokens GROUP BY user_id, expo_push_token HAVING COUNT(*) > 1
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS idx_device_tokens_user_token_unique
      ON device_tokens(user_id, expo_push_token);
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM sales WHERE idempotency_key IS NOT NULL AND deleted_at IS NULL
    GROUP BY clinic_id, idempotency_key HAVING COUNT(*) > 1
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_clinic_idempotency_unique
      ON sales(clinic_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL AND deleted_at IS NULL;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM inventory_positions WHERE deleted_at IS NULL
    GROUP BY organization_id, location_type, COALESCE(store_id, '00000000-0000-0000-0000-000000000000'::uuid),
             COALESCE(warehouse_id, '00000000-0000-0000-0000-000000000000'::uuid), medicine_id, batch_id
    HAVING COUNT(*) > 1
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_positions_unique_slot
      ON inventory_positions(
        organization_id,
        location_type,
        COALESCE(store_id, '00000000-0000-0000-0000-000000000000'::uuid),
        COALESCE(warehouse_id, '00000000-0000-0000-0000-000000000000'::uuid),
        medicine_id,
        batch_id
      )
      WHERE deleted_at IS NULL;
  END IF;
END $$;

-- 6. Rebuild daily_sales_summary materialized view to exclude soft-deleted sales
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_matviews WHERE schemaname = 'public' AND matviewname = 'daily_sales_summary') THEN
    DROP MATERIALIZED VIEW daily_sales_summary;
    CREATE MATERIALIZED VIEW daily_sales_summary AS
    SELECT
      s.clinic_id,
      (s.sale_date AT TIME ZONE 'Asia/Kolkata')::date AS sale_day,
      COUNT(*) FILTER (WHERE COALESCE(s.is_return, false) = false) AS bill_count,
      COALESCE(SUM(CASE WHEN COALESCE(s.is_return, false) THEN -ABS(s.net_amount) ELSE s.net_amount END), 0) AS revenue,
      COALESCE(SUM(CASE WHEN COALESCE(s.is_return, false) THEN -ABS(s.gst_amount) ELSE s.gst_amount END), 0) AS gst_total,
      COALESCE(AVG(CASE WHEN COALESCE(s.is_return, false) = false THEN s.net_amount END), 0) AS avg_basket,
      COUNT(DISTINCT s.customer_id) FILTER (WHERE COALESCE(s.is_return, false) = false) AS unique_customers
    FROM sales s
    WHERE s.deleted_at IS NULL
    GROUP BY s.clinic_id, (s.sale_date AT TIME ZONE 'Asia/Kolkata')::date
    WITH DATA;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_daily_sales_summary_pk
      ON daily_sales_summary(clinic_id, sale_day);
  END IF;
END $$;
