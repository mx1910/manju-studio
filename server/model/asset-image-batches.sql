CREATE TABLE manju_domain.asset_image_batches (
  project_id uuid NOT NULL REFERENCES manju_domain.short_film_briefs(project_id),
  request_id uuid NOT NULL,
  episode_id uuid NOT NULL CHECK (episode_id = project_id),
  script_version_id uuid NOT NULL,
  plan_hash text NOT NULL,
  estimated_units bigint NOT NULL CHECK (estimated_units >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_id, request_id),
  FOREIGN KEY (project_id, episode_id, script_version_id) REFERENCES manju_domain.script_approvals
);

CREATE TABLE manju_domain.asset_image_batch_jobs (
  project_id uuid NOT NULL,
  job_id uuid NOT NULL,
  request_id uuid NOT NULL,
  context_hash text NOT NULL,
  prior_selection uuid,
  admitted boolean NOT NULL,
  PRIMARY KEY (project_id, job_id),
  FOREIGN KEY (project_id, job_id) REFERENCES manju_domain.asset_image_jobs,
  FOREIGN KEY (project_id, request_id) REFERENCES manju_domain.asset_image_batches
);
CREATE INDEX asset_image_batch_waiting_idx ON manju_domain.asset_image_batch_jobs(project_id, job_id) WHERE NOT admitted;

CREATE VIEW manju_domain.active_generation_slots AS
SELECT requested_by FROM manju_domain.generation_jobs WHERE state IN ('queued', 'running', 'uncertain')
UNION ALL
SELECT image.requested_by FROM manju_domain.asset_image_jobs image
WHERE image.state IN ('queued', 'running', 'uncertain')
  AND NOT EXISTS (SELECT 1 FROM manju_domain.asset_image_batch_jobs batch
    WHERE (batch.project_id, batch.job_id) = (image.project_id, image.id) AND NOT batch.admitted);
