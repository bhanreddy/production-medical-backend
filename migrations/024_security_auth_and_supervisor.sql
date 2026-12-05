-- ============================================================================
-- MIGRATION 024: SECURITY, REFRESH TOKEN LIFECYCLE, SUPERVISOR AUTH & JOBS
-- ============================================================================
-- Safe additive migration. Preserves all existing data and _app_migrations history.

-- 1. Users: per-user hashed supervisor PIN & _local_id sync compatibility
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS supervisor_pin_hash TEXT,
  ADD COLUMN IF NOT EXISTS _local_id TEXT UNIQUE;

DO $$
BEGIN
  ALTER TABLE users ALTER COLUMN email DROP NOT NULL;
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

-- 2. Refresh token tracking for rotation, reuse detection, and explicit logout
CREATE TABLE IF NOT EXISTS user_refresh_tokens (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  jti             TEXT NOT NULL UNIQUE,
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family_id       UUID NOT NULL,
  token_hash      TEXT NOT NULL,
  expires_at      TIMESTAMPTZ NOT NULL,
  revoked_at      TIMESTAMPTZ,
  replaced_by_jti TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_user_refresh_tokens_user ON user_refresh_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_user_refresh_tokens_family ON user_refresh_tokens(family_id);
CREATE INDEX IF NOT EXISTS idx_user_refresh_tokens_expires ON user_refresh_tokens(expires_at);

-- 3. Scoped, expiring, single-use POS supervisor authorizations
ALTER TABLE supervisor_authorizations
  ADD COLUMN IF NOT EXISTS requesting_user_id UUID,
  ADD COLUMN IF NOT EXISTS entity_id TEXT,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS consumed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS consumed_sale_id UUID,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_sup_auth_lookup
  ON supervisor_authorizations(organization_id, store_id, status, consumed_at);

-- 4. Durable background job queue (for WhatsApp broadcasts and async tasks)
CREATE TABLE IF NOT EXISTS background_jobs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID,
  clinic_id       UUID REFERENCES clinics(id) ON DELETE CASCADE,
  job_type        TEXT NOT NULL,
  payload         JSONB NOT NULL DEFAULT '{}'::jsonb,
  status          TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 3,
  run_after       TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error      TEXT,
  result          JSONB,
  created_by      UUID,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_background_jobs_pending
  ON background_jobs(status, run_after)
  WHERE status IN ('PENDING', 'RUNNING');
CREATE INDEX IF NOT EXISTS idx_background_jobs_clinic
  ON background_jobs(clinic_id, created_at DESC);

-- 5. Enforce append-only immutability on audit_logs (prevent UPDATE / DELETE)
CREATE OR REPLACE FUNCTION prevent_audit_log_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only and cannot be modified or deleted';
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_logs_immutable ON audit_logs;
CREATE TRIGGER trg_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION prevent_audit_log_mutation();

-- 6. RLS & privilege hardening on newly added security/job tables
ALTER TABLE user_refresh_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE background_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON user_refresh_tokens, background_jobs FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON user_refresh_tokens, background_jobs FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON user_refresh_tokens, background_jobs FROM authenticated;
  END IF;
END $$;
