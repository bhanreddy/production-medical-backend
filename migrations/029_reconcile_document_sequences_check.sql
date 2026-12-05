-- ============================================================================
-- MIGRATION 029: RECONCILE DOCUMENT_SEQUENCES DOCUMENT_TYPE CHECK CONSTRAINT
-- ============================================================================
-- Aligns PostgreSQL document_sequences.document_type CHECK constraint with the
-- canonical DOCUMENT_TYPES domain enum (adding ORDER, PURCHASE_REQUISITION,
-- PURCHASE_QUOTATION, PURCHASE_INVOICE, and SUPPLIER_PAYMENT).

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
        AND c.contype = 'c'
        AND pg_get_constraintdef(c.oid) ILIKE '%document_type%'
    LOOP
      EXECUTE format('ALTER TABLE public.document_sequences DROP CONSTRAINT IF EXISTS %I', con_name);
    END LOOP;

    ALTER TABLE public.document_sequences
      ADD CONSTRAINT chk_document_sequences_document_type CHECK (
        document_type IN (
          'SALE_INVOICE',
          'SALE_RETURN',
          'PURCHASE',
          'PURCHASE_RETURN',
          'PURCHASE_ORDER',
          'PURCHASE_REQUISITION',
          'PURCHASE_QUOTATION',
          'PURCHASE_INVOICE',
          'GRN',
          'SUPPLIER_PAYMENT',
          'TRANSFER',
          'STOCK_ADJUSTMENT',
          'CREDIT_NOTE',
          'DEBIT_NOTE',
          'DELIVERY_ORDER',
          'ORDER'
        )
      );
  END IF;
END $$;
