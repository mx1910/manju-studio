CREATE TABLE manju_domain.asset_version_profiles (
  project_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  asset_version_id uuid NOT NULL,
  asset_type text NOT NULL CHECK (asset_type IN ('character', 'location')),
  details jsonb NOT NULL CHECK (jsonb_typeof(details) = 'object'),
  PRIMARY KEY (project_id, asset_id, asset_version_id),
  FOREIGN KEY (project_id, asset_id, asset_version_id) REFERENCES manju_domain.asset_versions,
  FOREIGN KEY (project_id, asset_id, asset_type) REFERENCES manju_domain.assets (project_id, id, kind)
);

CREATE TABLE manju_domain.asset_reference_views (
  project_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  asset_version_id uuid NOT NULL,
  media_id uuid NOT NULL,
  view text NOT NULL CHECK (view IN ('front', 'side', 'three-quarter', 'back', 'overview', 'detail', 'other')),
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 12),
  PRIMARY KEY (project_id, asset_id, asset_version_id, media_id),
  UNIQUE (project_id, asset_id, asset_version_id, ordinal),
  FOREIGN KEY (project_id, asset_id, asset_version_id) REFERENCES manju_domain.asset_version_profiles,
  FOREIGN KEY (project_id, asset_id, asset_version_id, media_id) REFERENCES manju_domain.asset_media_links
);

CREATE UNIQUE INDEX agent_runs_asset_requirements_idx
  ON manju_domain.agent_runs (project_id, episode_id, script_version_id, workflow_version)
  WHERE workflow_key = 'asset.requirements';

CREATE TABLE manju_domain.asset_requirement_sets (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  script_version_id uuid NOT NULL,
  run_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  review_id uuid NOT NULL,
  PRIMARY KEY (project_id, episode_id, script_version_id),
  CHECK (plan_id <> review_id),
  FOREIGN KEY (project_id, episode_id, script_version_id) REFERENCES manju_domain.script_approvals,
  FOREIGN KEY (project_id, episode_id, script_version_id, run_id)
    REFERENCES manju_domain.agent_runs (project_id, episode_id, script_version_id, id),
  FOREIGN KEY (project_id, run_id, plan_id) REFERENCES manju_domain.agent_artifacts,
  FOREIGN KEY (project_id, run_id, review_id) REFERENCES manju_domain.agent_artifacts
);

CREATE TRIGGER immutable_record BEFORE UPDATE ON manju_domain.asset_version_profiles
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();
CREATE TRIGGER immutable_record BEFORE UPDATE ON manju_domain.asset_reference_views
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();
CREATE TRIGGER immutable_record BEFORE UPDATE ON manju_domain.asset_requirement_sets
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();
