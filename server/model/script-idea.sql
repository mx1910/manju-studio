ALTER TABLE manju_domain.agent_tasks
  DROP CONSTRAINT agent_tasks_role_check,
  ADD CONSTRAINT agent_tasks_role_check CHECK (role IN ('planner', 'writer', 'asset', 'storyboard', 'reviewer', 'director'));

ALTER TABLE manju_domain.agent_artifacts
  DROP CONSTRAINT agent_artifacts_kind_check,
  ADD CONSTRAINT agent_artifacts_kind_check CHECK (
    kind IN ('story_plan', 'script_proposal', 'script_analysis', 'asset_plan', 'shot_plan', 'review_report')
  );

CREATE UNIQUE INDEX agent_runs_script_idea_idx
  ON manju_domain.agent_runs (project_id, episode_id, script_id, workflow_version)
  WHERE workflow_key = 'script.idea';

ALTER TABLE manju_domain.agent_runs
  ADD UNIQUE (project_id, episode_id, script_id, id);

CREATE TABLE manju_domain.script_idea_results (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  script_id uuid NOT NULL,
  run_id uuid NOT NULL,
  draft_version_id uuid NOT NULL,
  review_id uuid NOT NULL,
  PRIMARY KEY (project_id, run_id),
  UNIQUE (project_id, episode_id, draft_version_id),
  FOREIGN KEY (project_id, episode_id, script_id, run_id)
    REFERENCES manju_domain.agent_runs (project_id, episode_id, script_id, id),
  FOREIGN KEY (project_id, episode_id, script_id, draft_version_id)
    REFERENCES manju_domain.script_versions (project_id, episode_id, script_id, id),
  FOREIGN KEY (project_id, run_id, review_id) REFERENCES manju_domain.agent_artifacts
);
CREATE TRIGGER immutable_record BEFORE UPDATE ON manju_domain.script_idea_results
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();
