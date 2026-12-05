-- Rollback for 028_reconcile_medicines_storage_type.sql
ALTER TABLE IF EXISTS medicines
  DROP COLUMN IF EXISTS storage_type;
