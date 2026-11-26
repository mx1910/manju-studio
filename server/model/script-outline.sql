CREATE UNIQUE INDEX agent_runs_script_outline_idx
  ON manju_domain.agent_runs (project_id, episode_id, script_id, workflow_version)
  WHERE workflow_key = 'script.outline';

CREATE TABLE manju_domain.script_outline_settings (
  project_id uuid NOT NULL,
  run_id uuid NOT NULL,
  duration_seconds integer NOT NULL CHECK (duration_seconds BETWEEN 15 AND 300),
  PRIMARY KEY (project_id, run_id),
  FOREIGN KEY (project_id, run_id) REFERENCES manju_domain.agent_runs
);
CREATE TRIGGER immutable_record BEFORE UPDATE ON manju_domain.script_outline_settings
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();

CREATE TABLE manju_domain.script_outline_results (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  script_id uuid NOT NULL,
  run_id uuid NOT NULL,
  draft_version_id uuid NOT NULL,
  review_id uuid NOT NULL,
  PRIMARY KEY (project_id, run_id),
  UNIQUE (project_id, episode_id, draft_version_id),
  FOREIGN KEY (project_id, run_id) REFERENCES manju_domain.script_outline_settings,
  FOREIGN KEY (project_id, episode_id, script_id, run_id)
    REFERENCES manju_domain.agent_runs (project_id, episode_id, script_id, id),
  FOREIGN KEY (project_id, episode_id, script_id, draft_version_id)
    REFERENCES manju_domain.script_versions (project_id, episode_id, script_id, id),
  FOREIGN KEY (project_id, run_id, review_id) REFERENCES manju_domain.agent_artifacts
);
CREATE TRIGGER immutable_record BEFORE UPDATE ON manju_domain.script_outline_results
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();
