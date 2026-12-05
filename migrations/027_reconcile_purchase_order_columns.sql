-- ============================================================================
-- MIGRATION 027: RECONCILE PURCHASE_ORDERS ENTERPRISE COLUMNS & CONSTRAINTS
-- ============================================================================
-- Adds missing enterprise procurement columns to purchase_orders in PostgreSQL
-- (aligning PG with local-db.ts and PurchaseOrderService) and relaxes clinic_id
-- NOT NULL for multi-store/warehouse organization-level POs.

ALTER TABLE purchase_orders
  ADD COLUMN IF NOT EXISTS region_id UUID REFERENCES regions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS financial_year_id UUID,
  ADD COLUMN IF NOT EXISTS currency TEXT DEFAULT 'INR',
  ADD COLUMN IF NOT EXISTS payment_terms TEXT DEFAULT 'NET_30',
  ADD COLUMN IF NOT EXISTS delivery_location_type TEXT DEFAULT 'STORE',
  ADD COLUMN IF NOT EXISTS delivery_location_id UUID,
  ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT,
  ADD COLUMN IF NOT EXISTS terms_and_conditions TEXT,
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

DO $$
BEGIN
  ALTER TABLE purchase_orders ALTER COLUMN clinic_id DROP NOT NULL;
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_purchase_orders_org_idempotency
  ON purchase_orders(organization_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND deleted_at IS NULL;
