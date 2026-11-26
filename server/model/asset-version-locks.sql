CREATE FUNCTION manju_domain.lock_asset_version_for_approval() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM manju_domain.asset_versions version
  WHERE (version.project_id, version.asset_id, version.id)
    = (NEW.project_id, NEW.asset_id, NEW.asset_version_id)
  FOR NO KEY UPDATE;
  RETURN NEW;
END;
$$;

CREATE TRIGGER lock_asset_version BEFORE INSERT ON manju_domain.asset_approvals
  FOR EACH ROW EXECUTE FUNCTION manju_domain.lock_asset_version_for_approval();

CREATE FUNCTION manju_domain.protect_locked_asset_version_details() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  entry record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    entry := OLD;
  ELSE
    entry := NEW;
  END IF;
  PERFORM 1 FROM manju_domain.asset_versions version
  WHERE (version.project_id, version.asset_id, version.id)
    = (entry.project_id, entry.asset_id, entry.asset_version_id)
  FOR NO KEY UPDATE;
  IF EXISTS (
    SELECT 1 FROM manju_domain.asset_approvals approval
    WHERE (approval.project_id, approval.asset_id, approval.asset_version_id)
      = (entry.project_id, entry.asset_id, entry.asset_version_id)
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Approved asset version is locked';
  END IF;
  RETURN entry;
END;
$$;

CREATE TRIGGER protect_locked_details BEFORE INSERT OR DELETE ON manju_domain.asset_media_links
  FOR EACH ROW EXECUTE FUNCTION manju_domain.protect_locked_asset_version_details();
CREATE TRIGGER protect_locked_details BEFORE INSERT OR DELETE ON manju_domain.asset_version_profiles
  FOR EACH ROW EXECUTE FUNCTION manju_domain.protect_locked_asset_version_details();
CREATE TRIGGER protect_locked_details BEFORE INSERT OR DELETE ON manju_domain.asset_reference_views
  FOR EACH ROW EXECUTE FUNCTION manju_domain.protect_locked_asset_version_details();
