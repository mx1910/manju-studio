CREATE TABLE manju_domain.shot_review_issues (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  shot_id uuid NOT NULL,
  manifest_id uuid NOT NULL,
  id uuid NOT NULL,
  category text NOT NULL CHECK (category IN ('identity', 'costume', 'composition', 'continuity', 'prop', 'other')),
  severity text NOT NULL CHECK (severity IN ('warning', 'error')),
  description text NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 1000),
  created_by uuid NOT NULL REFERENCES manju_domain.accounts(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_id, episode_id, shot_id, id),
  FOREIGN KEY (project_id, episode_id, shot_id, manifest_id) REFERENCES manju_domain.generation_manifests
);
CREATE INDEX shot_review_manifest_idx
  ON manju_domain.shot_review_issues (project_id, episode_id, shot_id, manifest_id, created_at);

CREATE TABLE manju_domain.shot_review_issue_status (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  shot_id uuid NOT NULL,
  issue_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  status text NOT NULL CHECK (status IN ('open', 'resolved')),
  changed_by uuid NOT NULL REFERENCES manju_domain.accounts(id),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_id, episode_id, shot_id, issue_id, revision),
  FOREIGN KEY (project_id, episode_id, shot_id, issue_id) REFERENCES manju_domain.shot_review_issues
);

CREATE TRIGGER immutable_record BEFORE UPDATE ON manju_domain.shot_review_issues
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();
CREATE TRIGGER immutable_record BEFORE UPDATE ON manju_domain.shot_review_issue_status
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();
