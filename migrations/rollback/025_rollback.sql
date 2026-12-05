-- Rollback for 025_enterprise_schema_reconciliation.sql
DROP INDEX IF EXISTS idx_inventory_positions_unique_slot;
DROP INDEX IF EXISTS idx_sales_clinic_idempotency_unique;
DROP INDEX IF EXISTS idx_device_tokens_user_token_unique;
DROP INDEX IF EXISTS idx_subscription_invoices_payment_id_unique;
