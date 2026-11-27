CREATE TABLE manju_domain.generation_image_edits (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  shot_id uuid NOT NULL,
  job_id uuid NOT NULL,
  source_candidate_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  region jsonb NOT NULL CHECK (jsonb_typeof(region) = 'object'),
  instruction text NOT NULL CHECK (length(btrim(instruction)) BETWEEN 1 AND 1000),
  PRIMARY KEY (project_id, job_id),
  FOREIGN KEY (project_id, episode_id, shot_id, job_id)
    REFERENCES manju_domain.generation_jobs (project_id, episode_id, shot_id, id),
  FOREIGN KEY (project_id, episode_id, shot_id, source_candidate_id)
    REFERENCES manju_domain.shot_candidates (project_id, episode_id, shot_id, id),
  FOREIGN KEY (project_id, asset_id) REFERENCES manju_domain.assets (project_id, id)
);

CREATE TRIGGER immutable_record BEFORE UPDATE ON manju_domain.generation_image_edits
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();
