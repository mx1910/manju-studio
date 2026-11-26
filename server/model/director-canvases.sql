ALTER TABLE manju_domain.canvases
  ADD COLUMN script_version_id uuid,
  ADD COLUMN viewport jsonb NOT NULL DEFAULT '{"x":32,"y":32,"zoom":1}',
  ADD CONSTRAINT canvas_viewport_object CHECK (jsonb_typeof(viewport) = 'object'),
  ADD CONSTRAINT canvas_script_approval FOREIGN KEY (project_id, episode_id, script_version_id)
    REFERENCES manju_domain.script_approvals;
CREATE UNIQUE INDEX canvas_script_version_idx
  ON manju_domain.canvases (project_id, episode_id, script_version_id)
  WHERE script_version_id IS NOT NULL;

ALTER TABLE manju_domain.canvas_nodes
  ADD COLUMN asset_id uuid,
  ADD COLUMN asset_version_id uuid,
  ADD CONSTRAINT canvas_node_reference_kind CHECK (
    ((asset_id IS NULL) = (asset_version_id IS NULL)) AND (shot_id IS NULL OR asset_id IS NULL)
  ),
  ADD CONSTRAINT canvas_asset_approval FOREIGN KEY (project_id, asset_id, asset_version_id)
    REFERENCES manju_domain.asset_approvals;
