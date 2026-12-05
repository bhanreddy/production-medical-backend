-- Rollback for 029_reconcile_document_sequences_check.sql
ALTER TABLE IF EXISTS public.document_sequences
  DROP CONSTRAINT IF EXISTS chk_document_sequences_document_type;
