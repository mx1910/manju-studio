CREATE TABLE manju_domain.image_job_approvals (
  project_id uuid NOT NULL,
  job_id uuid NOT NULL,
  provider_id text NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 64),
  model_id text NOT NULL CHECK (length(model_id) BETWEEN 1 AND 128),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
  confirmed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_id, job_id),
  FOREIGN KEY (project_id, job_id) REFERENCES manju_domain.generation_jobs (project_id, id)
);

CREATE TRIGGER immutable_record BEFORE UPDATE ON manju_domain.image_job_approvals
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();
