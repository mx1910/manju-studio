CREATE TABLE manju_domain.project_style_selections (
  project_id uuid PRIMARY KEY REFERENCES manju_domain.projects(id),
  asset_id uuid NOT NULL,
  asset_version_id uuid NOT NULL,
  asset_kind text GENERATED ALWAYS AS ('style') STORED,
  FOREIGN KEY (project_id, asset_id, asset_kind) REFERENCES manju_domain.assets (project_id, id, kind),
  FOREIGN KEY (project_id, asset_id, asset_version_id) REFERENCES manju_domain.asset_approvals
);

ALTER TABLE manju_domain.shot_asset_bindings
  ADD COLUMN local_change text CHECK (local_change IN ('locked', 'allowed'));
