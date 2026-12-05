-- Rollback for 030_reconcile_enterprise_fixes.sql
DROP INDEX IF EXISTS public.idx_document_sequences_unique_active;
DROP INDEX IF EXISTS public.idx_inv_class_unique_active;
DROP INDEX IF EXISTS public.idx_inventory_alerts_dedup_active;

ALTER TABLE IF EXISTS public.sale_items
  DROP COLUMN IF EXISTS igst_amount,
  DROP COLUMN IF EXISTS sgst_amount,
  DROP COLUMN IF EXISTS cgst_amount;

ALTER TABLE IF EXISTS public.sales
  DROP COLUMN IF EXISTS customer_gstin,
  DROP COLUMN IF EXISTS is_interstate,
  DROP COLUMN IF EXISTS igst_amount,
  DROP COLUMN IF EXISTS sgst_amount,
  DROP COLUMN IF EXISTS cgst_amount;

ALTER TABLE IF EXISTS public.stores
  DROP COLUMN IF EXISTS home_delivery_enabled;

ALTER TABLE IF EXISTS public.medicine_batches
  DROP COLUMN IF EXISTS is_recalled;
