ALTER TABLE manju_domain.generation_jobs
  ADD COLUMN attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  ADD COLUMN failure_code text CHECK (
    failure_code IS NULL OR (state = 'failed' AND failure_code IN ('invalid_plan', 'execution_failed', 'recovery_limit'))
  );
