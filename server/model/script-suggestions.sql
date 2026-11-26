ALTER TABLE manju_domain.agent_artifacts
  DROP CONSTRAINT agent_artifacts_kind_check,
  ADD CONSTRAINT agent_artifacts_kind_check CHECK (
    kind IN ('story_plan', 'script_proposal', 'script_analysis', 'script_suggestions', 'asset_plan', 'shot_plan', 'review_report')
  );

CREATE UNIQUE INDEX agent_runs_script_suggestions_idx
  ON manju_domain.agent_runs (project_id, episode_id, script_version_id, workflow_version)
  WHERE workflow_key = 'script.suggestions';

CREATE TABLE manju_domain.script_suggestion_sets (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  script_version_id uuid NOT NULL,
  run_id uuid NOT NULL,
  proposal_id uuid NOT NULL,
  review_id uuid NOT NULL,
  PRIMARY KEY (project_id, episode_id, script_version_id),
  CHECK (proposal_id <> review_id),
  FOREIGN KEY (project_id, episode_id, script_version_id, run_id)
    REFERENCES manju_domain.agent_runs (project_id, episode_id, script_version_id, id),
  FOREIGN KEY (project_id, run_id, proposal_id) REFERENCES manju_domain.agent_artifacts,
  FOREIGN KEY (project_id, run_id, review_id) REFERENCES manju_domain.agent_artifacts
);

CREATE TABLE manju_domain.script_suggestions (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  script_version_id uuid NOT NULL,
  id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 15),
  type text NOT NULL CHECK (type IN ('action', 'dialogue', 'format')),
  source_start integer NOT NULL CHECK (source_start >= 0),
  source_end integer NOT NULL CHECK (source_end > source_start),
  excerpt text NOT NULL,
  replacement text NOT NULL CHECK (replacement <> excerpt),
  reason text NOT NULL,
  impact text NOT NULL,
  PRIMARY KEY (project_id, episode_id, script_version_id, id),
  UNIQUE (project_id, episode_id, script_version_id, ordinal),
  FOREIGN KEY (project_id, episode_id, script_version_id) REFERENCES manju_domain.script_suggestion_sets
);

CREATE TABLE manju_domain.script_suggestion_decisions (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  script_version_id uuid NOT NULL,
  suggestion_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('accepted', 'rejected')),
  script_id uuid NOT NULL,
  draft_version_id uuid,
  decided_by uuid NOT NULL REFERENCES manju_domain.accounts(id),
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_id, episode_id, script_version_id, suggestion_id),
  CHECK ((decision = 'accepted') = (draft_version_id IS NOT NULL)),
  CHECK (draft_version_id IS NULL OR draft_version_id <> script_version_id),
  FOREIGN KEY (project_id, episode_id, script_version_id, suggestion_id) REFERENCES manju_domain.script_suggestions,
  FOREIGN KEY (project_id, episode_id, script_id, script_version_id)
    REFERENCES manju_domain.script_versions (project_id, episode_id, script_id, id),
  FOREIGN KEY (project_id, episode_id, script_id, draft_version_id)
    REFERENCES manju_domain.script_versions (project_id, episode_id, script_id, id)
);

CREATE TRIGGER immutable_record BEFORE UPDATE ON manju_domain.script_suggestion_sets
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();
CREATE TRIGGER immutable_record BEFORE UPDATE ON manju_domain.script_suggestions
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();
CREATE TRIGGER immutable_record BEFORE UPDATE ON manju_domain.script_suggestion_decisions
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();
