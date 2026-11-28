CREATE TABLE manju_domain.asset_image_jobs (
  project_id uuid NOT NULL,
  id uuid NOT NULL,
  asset_id uuid NOT NULL,
  base_version_id uuid NOT NULL,
  idempotency_key uuid NOT NULL,
  requested_by uuid NOT NULL REFERENCES manju_domain.accounts(id),
  state text NOT NULL CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'uncertain', 'cancelled')),
  snapshot jsonb NOT NULL CHECK (
    jsonb_typeof(snapshot) = 'object'
    AND snapshot ?& ARRAY['prompt', 'aspect', 'modelId']
    AND snapshot - ARRAY['prompt', 'aspect', 'modelId'] = '{}'::jsonb
    AND jsonb_typeof(snapshot -> 'prompt') = 'string'
    AND length(snapshot ->> 'prompt') BETWEEN 1 AND 12000
    AND jsonb_typeof(snapshot -> 'aspect') = 'string'
    AND snapshot ->> 'aspect' IN ('1:1', '16:9')
    AND jsonb_typeof(snapshot -> 'modelId') = 'string'
    AND length(snapshot ->> 'modelId') BETWEEN 1 AND 128
  ),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  reserved_units integer NOT NULL CHECK (reserved_units BETWEEN 1 AND 1000000000),
  actual_units integer CHECK (actual_units BETWEEN 0 AND reserved_units),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_token uuid,
  lease_expires_at timestamptz,
  submission_started_at timestamptz,
  failure_code text CHECK (
    failure_code IS NULL OR (state = 'failed' AND failure_code IN ('invalid_plan', 'execution_failed', 'recovery_limit'))
  ),
  result_version_id uuid,
  PRIMARY KEY (project_id, id),
  UNIQUE (project_id, idempotency_key),
  UNIQUE (project_id, asset_id, result_version_id),
  UNIQUE (project_id, id, state, reserved_units, actual_units),
  FOREIGN KEY (project_id, asset_id, base_version_id) REFERENCES manju_domain.asset_versions,
  FOREIGN KEY (project_id, asset_id, result_version_id) REFERENCES manju_domain.asset_versions,
  CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL)),
  CHECK ((state = 'running') = (lease_token IS NOT NULL)),
  CHECK ((state IN ('succeeded', 'failed')) = (actual_units IS NOT NULL)),
  CHECK ((state = 'succeeded') = (result_version_id IS NOT NULL)),
  CHECK (result_version_id IS NULL OR result_version_id <> base_version_id),
  CHECK (state IN ('running', 'succeeded', 'failed', 'uncertain') OR submission_started_at IS NULL)
);

CREATE INDEX asset_image_jobs_queued_idx
  ON manju_domain.asset_image_jobs (created_at, project_id, id) WHERE state = 'queued';
CREATE INDEX asset_image_jobs_expired_idx
  ON manju_domain.asset_image_jobs (lease_expires_at) WHERE state = 'running';
CREATE INDEX asset_image_jobs_active_account_idx
  ON manju_domain.asset_image_jobs (requested_by) WHERE state IN ('queued', 'running', 'uncertain');
CREATE INDEX asset_image_jobs_listing_idx
  ON manju_domain.asset_image_jobs (project_id, asset_id, created_at DESC, id DESC);

CREATE TRIGGER asset_image_job_plan_immutable
  BEFORE UPDATE OF project_id, id, asset_id, base_version_id, idempotency_key, requested_by,
    snapshot, snapshot_sha256, reserved_units, created_at ON manju_domain.asset_image_jobs
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();

CREATE TABLE manju_domain.asset_image_settlements (
  project_id uuid NOT NULL,
  job_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('succeeded', 'failed')),
  reserved_units integer NOT NULL CHECK (reserved_units BETWEEN 1 AND 1000000000),
  actual_units integer NOT NULL CHECK (actual_units BETWEEN 0 AND reserved_units),
  settled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_id, job_id),
  FOREIGN KEY (project_id, job_id, outcome, reserved_units, actual_units)
    REFERENCES manju_domain.asset_image_jobs (project_id, id, state, reserved_units, actual_units)
);

CREATE TRIGGER asset_image_settlement_immutable
  BEFORE UPDATE ON manju_domain.asset_image_settlements
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();
