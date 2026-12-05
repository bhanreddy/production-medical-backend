-- ============================================================================
-- MIGRATION 028: RECONCILE MEDICINES STORAGE_TYPE FOR OMS COLD-CHAIN FULFILMENT
-- ============================================================================
-- Aligns PostgreSQL `medicines` table with `local-db.ts` and
-- `FulfilmentEngine.evaluateFulfilment` which selects `storage_type`.

ALTER TABLE medicines
  ADD COLUMN IF NOT EXISTS storage_type TEXT;
