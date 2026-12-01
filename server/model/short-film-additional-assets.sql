CREATE TABLE manju_domain.short_film_additional_assets (
  project_id uuid NOT NULL REFERENCES manju_domain.short_film_briefs(project_id),
  episode_id uuid NOT NULL CHECK (episode_id = project_id),
  script_version_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  PRIMARY KEY (project_id, script_version_id, asset_id),
  FOREIGN KEY (project_id, episode_id, script_version_id) REFERENCES manju_domain.script_approvals,
  FOREIGN KEY (project_id, asset_id) REFERENCES manju_domain.assets DEFERRABLE INITIALLY DEFERRED
);
