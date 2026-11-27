ALTER TABLE manju_domain.generation_jobs
  ADD COLUMN provider_poll_until timestamptz,
  ADD CONSTRAINT generation_job_provider_poll_receipt CHECK (
    provider_poll_until IS NULL OR (kind = 'video' AND external_task_id IS NOT NULL)
  );
