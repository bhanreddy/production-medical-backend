-- Rollback for 024_security_auth_and_supervisor.sql
DROP TRIGGER IF EXISTS trg_audit_logs_immutable ON audit_logs;
DROP FUNCTION IF EXISTS prevent_audit_log_mutation();
DROP TABLE IF EXISTS background_jobs;
DROP TABLE IF EXISTS user_refresh_tokens;
ALTER TABLE supervisor_authorizations
  DROP COLUMN IF EXISTS deleted_at,
  DROP COLUMN IF EXISTS consumed_sale_id,
  DROP COLUMN IF EXISTS consumed_at,
  DROP COLUMN IF EXISTS expires_at;
ALTER TABLE users
  DROP COLUMN IF EXISTS supervisor_pin_hash;
