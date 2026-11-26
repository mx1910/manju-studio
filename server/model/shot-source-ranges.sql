ALTER TABLE manju_domain.shot_revisions
  ADD COLUMN source_start integer,
  ADD COLUMN source_end integer,
  ADD CONSTRAINT shot_revision_source_range CHECK (
    (source_start IS NULL AND source_end IS NULL)
    OR (source_start >= 0 AND source_end > source_start AND source_start IS NOT NULL AND source_end IS NOT NULL)
  );

CREATE FUNCTION manju_domain.verify_shot_source_range() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source_start IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM manju_domain.scenes scene
    WHERE (scene.project_id, scene.episode_id, scene.script_version_id, scene.id)
      = (NEW.project_id, NEW.episode_id, NEW.script_version_id, NEW.scene_id)
      AND NEW.source_start >= scene.source_start AND NEW.source_end <= scene.source_end
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Shot source range must lie within the pinned scene';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER validate_shot_source_range BEFORE INSERT ON manju_domain.shot_revisions
  FOR EACH ROW EXECUTE FUNCTION manju_domain.verify_shot_source_range();
