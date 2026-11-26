ALTER TABLE manju_domain.agent_runs ADD COLUMN workflow_key text NOT NULL DEFAULT 'legacy';
CREATE UNIQUE INDEX agent_runs_script_analysis_idx
  ON manju_domain.agent_runs (project_id, episode_id, script_version_id, workflow_version)
  WHERE workflow_key = 'script.analysis';

ALTER TABLE manju_domain.agent_artifacts
  DROP CONSTRAINT agent_artifacts_kind_check,
  ADD CONSTRAINT agent_artifacts_kind_check CHECK (
    kind IN ('script_proposal', 'script_analysis', 'asset_plan', 'shot_plan', 'review_report')
  );

ALTER TABLE manju_domain.agent_runs
  ADD UNIQUE (project_id, episode_id, script_version_id, id);
CREATE TRIGGER immutable_record BEFORE UPDATE ON manju_domain.agent_runs
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();

CREATE TABLE manju_domain.script_analyses (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  script_version_id uuid NOT NULL,
  run_id uuid NOT NULL,
  analysis_id uuid NOT NULL,
  review_id uuid NOT NULL,
  PRIMARY KEY (project_id, episode_id, script_version_id, run_id),
  CHECK (analysis_id <> review_id),
  FOREIGN KEY (project_id, episode_id, script_version_id, run_id)
    REFERENCES manju_domain.agent_runs (project_id, episode_id, script_version_id, id),
  FOREIGN KEY (project_id, run_id, analysis_id) REFERENCES manju_domain.agent_artifacts,
  FOREIGN KEY (project_id, run_id, review_id) REFERENCES manju_domain.agent_artifacts
);
CREATE TRIGGER immutable_record BEFORE UPDATE ON manju_domain.script_analyses
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();
