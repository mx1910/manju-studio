ALTER TABLE manju_domain.shot_asset_bindings
  ADD COLUMN spatial_constraints jsonb,
  ADD COLUMN holder_character_id uuid GENERATED ALWAYS AS (
    (spatial_constraints ->> 'holderCharacterId')::uuid
  ) STORED,
  ADD COLUMN holder_kind text GENERATED ALWAYS AS (
    CASE WHEN spatial_constraints ->> 'holderCharacterId' IS NOT NULL THEN 'character' END
  ) STORED,
  ADD CONSTRAINT binding_spatial_type CHECK (
    spatial_constraints IS NULL OR (
      jsonb_typeof(spatial_constraints) = 'object'
      AND spatial_constraints ? 'kind'
      AND spatial_constraints ->> 'kind' IS NOT NULL
      AND spatial_constraints ->> 'kind' = asset_kind
      AND asset_kind IN ('character', 'prop')
    )
  ),
  ADD CONSTRAINT binding_holder_prop_only CHECK (holder_character_id IS NULL OR asset_kind = 'prop'),
  ADD CONSTRAINT binding_holder_character_scope FOREIGN KEY (project_id, holder_character_id, holder_kind)
    REFERENCES manju_domain.assets (project_id, id, kind),
  ADD CONSTRAINT binding_holder_same_revision
    FOREIGN KEY (project_id, episode_id, shot_id, shot_revision_id, holder_character_id)
    REFERENCES manju_domain.shot_asset_bindings (project_id, episode_id, shot_id, shot_revision_id, asset_id)
    DEFERRABLE INITIALLY DEFERRED;
