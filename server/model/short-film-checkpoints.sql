CREATE TABLE manju_domain.short_film_checkpoints (
  project_id uuid NOT NULL REFERENCES manju_domain.short_film_briefs(project_id),
  episode_id uuid NOT NULL CHECK (episode_id = project_id),
  script_version_id uuid NOT NULL,
  stage text NOT NULL CHECK (stage IN ('asset-design', 'asset-images', 'storyboard', 'keyframes', 'videos')),
  confirmed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_id, episode_id, script_version_id, stage),
  FOREIGN KEY (project_id, episode_id, script_version_id) REFERENCES manju_domain.script_approvals
);
