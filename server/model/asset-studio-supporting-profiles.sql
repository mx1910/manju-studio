ALTER TABLE manju_domain.asset_version_profiles
  DROP CONSTRAINT asset_version_profiles_asset_type_check,
  ADD CONSTRAINT asset_version_profiles_asset_type_check
    CHECK (asset_type IN ('character', 'location', 'look', 'prop', 'style')),
  ADD COLUMN holder_character_id uuid,
  ADD COLUMN holder_kind text GENERATED ALWAYS AS (
    CASE WHEN holder_character_id IS NOT NULL THEN 'character' END
  ) STORED,
  ADD CONSTRAINT asset_profile_prop_holder_only
    CHECK (holder_character_id IS NULL OR asset_type = 'prop'),
  ADD CONSTRAINT asset_profile_holder_character
    FOREIGN KEY (project_id, holder_character_id, holder_kind)
      REFERENCES manju_domain.assets (project_id, id, kind);
