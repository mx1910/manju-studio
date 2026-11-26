ALTER TABLE manju_domain.generation_jobs
  ADD COLUMN requested_by uuid NOT NULL REFERENCES manju_domain.accounts(id),
  ADD COLUMN reserved_units integer NOT NULL CHECK (reserved_units >= 0),
  ADD COLUMN actual_units integer CHECK (actual_units BETWEEN 0 AND reserved_units),
  ADD COLUMN lease_token uuid,
  ADD COLUMN lease_expires_at timestamptz,
  ADD CONSTRAINT generation_job_project_identity UNIQUE (project_id, id),
  ADD CONSTRAINT generation_job_lease_pair CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL)),
  ADD CONSTRAINT generation_job_running_lease CHECK ((state = 'running') = (lease_token IS NOT NULL)),
  ADD CONSTRAINT generation_job_confirmed_charge CHECK ((state IN ('succeeded', 'failed')) = (actual_units IS NOT NULL));

CREATE INDEX generation_jobs_queued_idx
  ON manju_domain.generation_jobs (created_at, project_id, id) WHERE state = 'queued';
CREATE INDEX generation_jobs_expired_idx
  ON manju_domain.generation_jobs (lease_expires_at) WHERE state = 'running';
CREATE INDEX generation_jobs_active_account_idx
  ON manju_domain.generation_jobs (requested_by) WHERE state IN ('queued', 'running', 'uncertain');

CREATE TABLE manju_domain.generation_budgets (
  account_id uuid PRIMARY KEY REFERENCES manju_domain.accounts(id),
  available_units bigint NOT NULL DEFAULT 0 CHECK (available_units >= 0),
  held_units bigint NOT NULL DEFAULT 0 CHECK (held_units >= 0)
);

CREATE TABLE manju_domain.generation_settlements (
  project_id uuid NOT NULL,
  job_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('succeeded', 'failed')),
  reserved_units integer NOT NULL CHECK (reserved_units >= 0),
  actual_units integer NOT NULL CHECK (actual_units BETWEEN 0 AND reserved_units),
  settled_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, job_id),
  FOREIGN KEY (project_id, job_id) REFERENCES manju_domain.generation_jobs(project_id, id)
);
CREATE TRIGGER generation_settlement_immutable
  BEFORE UPDATE ON manju_domain.generation_settlements
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();
