-- Rollback for 027_reconcile_purchase_order_columns.sql
DROP INDEX IF EXISTS idx_purchase_orders_org_idempotency;
ALTER TABLE IF EXISTS purchase_orders
  DROP COLUMN IF EXISTS region_id,
  DROP COLUMN IF EXISTS financial_year_id,
  DROP COLUMN IF EXISTS currency,
  DROP COLUMN IF EXISTS payment_terms,
  DROP COLUMN IF EXISTS delivery_location_type,
  DROP COLUMN IF EXISTS delivery_location_id,
  DROP COLUMN IF EXISTS sent_at,
  DROP COLUMN IF EXISTS confirmed_at,
  DROP COLUMN IF EXISTS cancelled_at,
  DROP COLUMN IF EXISTS rejection_reason,
  DROP COLUMN IF EXISTS terms_and_conditions,
  DROP COLUMN IF EXISTS idempotency_key;
