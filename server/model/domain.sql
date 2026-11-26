-- Apply atomically to a database where manju_domain does not yet exist.
CREATE SCHEMA manju_domain;
SET LOCAL search_path = manju_domain, pg_catalog;

CREATE TABLE accounts (
  id uuid PRIMARY KEY
);

CREATE TABLE workspaces (
  id uuid PRIMARY KEY,
  title text NOT NULL CHECK (length(btrim(title)) > 0)
);

CREATE TABLE workspace_members (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  account_id uuid NOT NULL REFERENCES accounts(id),
  role text NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
  PRIMARY KEY (workspace_id, account_id)
);
CREATE INDEX workspace_members_account_idx ON workspace_members (account_id, workspace_id);

CREATE TABLE projects (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  title text NOT NULL CHECK (length(btrim(title)) > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX projects_workspace_idx ON projects (workspace_id, id);

CREATE TABLE episodes (
  project_id uuid NOT NULL REFERENCES projects(id),
  id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  title text NOT NULL,
  PRIMARY KEY (project_id, id),
  UNIQUE (project_id, ordinal)
);

CREATE TABLE media_files (
  project_id uuid NOT NULL REFERENCES projects(id),
  id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  kind text NOT NULL CHECK (kind IN ('image', 'video', 'audio', 'document')),
  filename text NOT NULL DEFAULT '',
  object_key text NOT NULL UNIQUE CHECK (length(object_key) > 0),
  mime_type text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, id),
  UNIQUE (project_id, ordinal),
  UNIQUE (project_id, id, kind)
);

CREATE TABLE scripts (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  id uuid NOT NULL,
  mode text NOT NULL CHECK (mode IN ('import', 'idea', 'outline')),
  original_text text NOT NULL CHECK (length(btrim(original_text)) > 0),
  original_file_id uuid,
  original_filename text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, episode_id, id),
  FOREIGN KEY (project_id, episode_id) REFERENCES episodes(project_id, id),
  FOREIGN KEY (project_id, original_file_id) REFERENCES media_files(project_id, id)
);

CREATE TABLE script_versions (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  script_id uuid NOT NULL,
  id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  base_version_id uuid CHECK (base_version_id <> id),
  kind text NOT NULL CHECK (kind IN ('parsed', 'template', 'generated', 'edited')),
  body text NOT NULL CHECK (length(btrim(body)) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, episode_id, id),
  UNIQUE (project_id, episode_id, ordinal),
  UNIQUE (project_id, episode_id, script_id, id),
  FOREIGN KEY (project_id, episode_id, script_id) REFERENCES scripts(project_id, episode_id, id),
  FOREIGN KEY (project_id, episode_id, script_id, base_version_id)
    REFERENCES script_versions(project_id, episode_id, script_id, id)
);

CREATE TABLE script_approvals (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  script_version_id uuid NOT NULL,
  origin text NOT NULL DEFAULT 'human' CHECK (origin IN ('human', 'legacy')),
  approved_by uuid REFERENCES accounts(id),
  approved_at timestamptz DEFAULT now(),
  PRIMARY KEY (project_id, episode_id, script_version_id),
  CHECK ((origin = 'human' AND approved_by IS NOT NULL AND approved_at IS NOT NULL) OR
         (origin = 'legacy' AND approved_by IS NULL)),
  FOREIGN KEY (project_id, episode_id, script_version_id) REFERENCES script_versions(project_id, episode_id, id)
);

CREATE TABLE episode_script_selections (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  script_version_id uuid NOT NULL,
  PRIMARY KEY (project_id, episode_id),
  FOREIGN KEY (project_id, episode_id, script_version_id) REFERENCES script_approvals
);

CREATE TABLE scenes (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  script_version_id uuid NOT NULL,
  id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  title text NOT NULL,
  location text NOT NULL DEFAULT '',
  characters text[] NOT NULL DEFAULT '{}',
  source_start integer NOT NULL CHECK (source_start >= 0),
  source_end integer NOT NULL CHECK (source_end > source_start),
  PRIMARY KEY (project_id, episode_id, script_version_id, id),
  UNIQUE (project_id, episode_id, script_version_id, ordinal),
  FOREIGN KEY (project_id, episode_id, script_version_id) REFERENCES script_versions(project_id, episode_id, id)
);

CREATE TABLE assets (
  project_id uuid NOT NULL REFERENCES projects(id),
  id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  kind text NOT NULL CHECK (kind IN ('character', 'look', 'location', 'prop', 'style')),
  name text NOT NULL,
  character_id uuid,
  character_kind text GENERATED ALWAYS AS (CASE WHEN character_id IS NOT NULL THEN 'character' END) STORED,
  PRIMARY KEY (project_id, id),
  UNIQUE (project_id, ordinal),
  UNIQUE (project_id, id, kind),
  CHECK ((kind = 'look') = (character_id IS NOT NULL)),
  FOREIGN KEY (project_id, character_id, character_kind) REFERENCES assets(project_id, id, kind)
);

CREATE TABLE asset_versions (
  project_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  description text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, asset_id, id),
  UNIQUE (project_id, asset_id, revision),
  FOREIGN KEY (project_id, asset_id) REFERENCES assets(project_id, id)
);

CREATE TABLE asset_media_links (
  project_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  asset_version_id uuid NOT NULL,
  media_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  PRIMARY KEY (project_id, asset_id, asset_version_id, media_id),
  UNIQUE (project_id, asset_id, asset_version_id, ordinal),
  FOREIGN KEY (project_id, asset_id, asset_version_id) REFERENCES asset_versions,
  FOREIGN KEY (project_id, media_id) REFERENCES media_files(project_id, id)
);

CREATE TABLE asset_approvals (
  project_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  asset_version_id uuid NOT NULL,
  origin text NOT NULL DEFAULT 'human' CHECK (origin IN ('human', 'legacy')),
  approved_by uuid REFERENCES accounts(id),
  approved_at timestamptz DEFAULT now(),
  PRIMARY KEY (project_id, asset_id, asset_version_id),
  CHECK ((origin = 'human' AND approved_by IS NOT NULL AND approved_at IS NOT NULL) OR
         (origin = 'legacy' AND approved_by IS NULL)),
  FOREIGN KEY (project_id, asset_id, asset_version_id) REFERENCES asset_versions
);

CREATE TABLE asset_selections (
  project_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  asset_version_id uuid NOT NULL,
  PRIMARY KEY (project_id, asset_id),
  FOREIGN KEY (project_id, asset_id, asset_version_id) REFERENCES asset_approvals
);

CREATE TABLE shots (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  PRIMARY KEY (project_id, episode_id, id),
  UNIQUE (project_id, episode_id, ordinal),
  FOREIGN KEY (project_id, episode_id) REFERENCES episodes(project_id, id)
);

CREATE TABLE shot_revisions (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  shot_id uuid NOT NULL,
  id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  script_version_id uuid NOT NULL,
  scene_id uuid NOT NULL,
  title text NOT NULL,
  description text NOT NULL,
  composition text NOT NULL DEFAULT '',
  duration_ms integer NOT NULL CHECK (duration_ms > 0),
  aspect text NOT NULL CHECK (aspect IN ('9:16', '16:9', '1:1')),
  PRIMARY KEY (project_id, episode_id, shot_id, id),
  UNIQUE (project_id, episode_id, shot_id, revision),
  UNIQUE (project_id, episode_id, shot_id, id, script_version_id),
  FOREIGN KEY (project_id, episode_id, shot_id) REFERENCES shots,
  FOREIGN KEY (project_id, episode_id, script_version_id, scene_id) REFERENCES scenes,
  FOREIGN KEY (project_id, episode_id, script_version_id) REFERENCES script_approvals
);

CREATE TABLE shot_asset_bindings (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  shot_id uuid NOT NULL,
  shot_revision_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  asset_kind text NOT NULL,
  asset_version_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  direction text NOT NULL DEFAULT '',
  PRIMARY KEY (project_id, episode_id, shot_id, shot_revision_id, asset_id),
  UNIQUE (project_id, episode_id, shot_id, shot_revision_id, ordinal),
  FOREIGN KEY (project_id, episode_id, shot_id, shot_revision_id) REFERENCES shot_revisions,
  FOREIGN KEY (project_id, asset_id, asset_kind) REFERENCES assets(project_id, id, kind),
  FOREIGN KEY (project_id, asset_id, asset_version_id) REFERENCES asset_approvals
);
CREATE UNIQUE INDEX shot_primary_location_idx
  ON shot_asset_bindings (project_id, episode_id, shot_id, shot_revision_id) WHERE asset_kind = 'location';
CREATE INDEX shot_asset_versions_idx ON shot_asset_bindings (project_id, asset_id, asset_version_id);

CREATE TABLE story_events (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  script_version_id uuid NOT NULL,
  sequence integer NOT NULL CHECK (sequence > 0),
  scene_id uuid NOT NULL,
  subject_asset_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('costume', 'prop_holder', 'position', 'environment', 'note')),
  change jsonb NOT NULL CHECK (jsonb_typeof(change) = 'object'),
  approved_by uuid NOT NULL REFERENCES accounts(id),
  PRIMARY KEY (project_id, episode_id, script_version_id, sequence),
  FOREIGN KEY (project_id, episode_id, script_version_id, scene_id) REFERENCES scenes,
  FOREIGN KEY (project_id, episode_id, script_version_id) REFERENCES script_approvals,
  FOREIGN KEY (project_id, subject_asset_id) REFERENCES assets(project_id, id)
);

CREATE TABLE state_snapshots (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  script_version_id uuid NOT NULL,
  id uuid NOT NULL,
  through_sequence integer,
  state jsonb NOT NULL CHECK (jsonb_typeof(state) = 'object'),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  PRIMARY KEY (project_id, episode_id, script_version_id, id),
  FOREIGN KEY (project_id, episode_id, script_version_id) REFERENCES script_approvals,
  FOREIGN KEY (project_id, episode_id, script_version_id, through_sequence) REFERENCES story_events
);

CREATE TABLE canvases (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  id uuid NOT NULL,
  title text NOT NULL,
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  PRIMARY KEY (project_id, episode_id, id),
  FOREIGN KEY (project_id, episode_id) REFERENCES episodes(project_id, id)
);

CREATE TABLE canvas_nodes (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  canvas_id uuid NOT NULL,
  id text NOT NULL,
  shot_id uuid,
  layout jsonb NOT NULL CHECK (jsonb_typeof(layout) = 'object'),
  PRIMARY KEY (project_id, episode_id, canvas_id, id),
  FOREIGN KEY (project_id, episode_id, canvas_id) REFERENCES canvases,
  FOREIGN KEY (project_id, episode_id, shot_id) REFERENCES shots
);

CREATE TABLE canvas_edges (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  canvas_id uuid NOT NULL,
  id text NOT NULL,
  source_node_id text NOT NULL,
  target_node_id text NOT NULL,
  PRIMARY KEY (project_id, episode_id, canvas_id, id),
  FOREIGN KEY (project_id, episode_id, canvas_id, source_node_id) REFERENCES canvas_nodes,
  FOREIGN KEY (project_id, episode_id, canvas_id, target_node_id) REFERENCES canvas_nodes
);

CREATE TABLE generation_manifests (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  shot_id uuid NOT NULL,
  id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  shot_revision_id uuid NOT NULL,
  script_version_id uuid NOT NULL,
  state_snapshot_id uuid,
  snapshot_version integer NOT NULL DEFAULT 1 CHECK (snapshot_version >= 0),
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, episode_id, shot_id, id),
  UNIQUE (project_id, episode_id, ordinal),
  UNIQUE (project_id, episode_id, shot_id, sha256),
  CHECK (snapshot_version = 0 OR state_snapshot_id IS NOT NULL),
  FOREIGN KEY (project_id, episode_id, shot_id, shot_revision_id, script_version_id)
    REFERENCES shot_revisions(project_id, episode_id, shot_id, id, script_version_id),
  FOREIGN KEY (project_id, episode_id, script_version_id, state_snapshot_id) REFERENCES state_snapshots
);

CREATE TABLE generation_jobs (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  shot_id uuid NOT NULL,
  id uuid NOT NULL,
  manifest_id uuid NOT NULL,
  idempotency_key uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('image', 'video')),
  state text NOT NULL CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'uncertain', 'cancelled')),
  external_task_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, episode_id, shot_id, id),
  UNIQUE (project_id, idempotency_key),
  UNIQUE (project_id, episode_id, shot_id, id, kind, state),
  FOREIGN KEY (project_id, episode_id, shot_id, manifest_id) REFERENCES generation_manifests
);

CREATE TABLE shot_candidates (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  shot_id uuid NOT NULL,
  id uuid NOT NULL,
  job_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('image', 'video')),
  job_state text GENERATED ALWAYS AS ('succeeded') STORED,
  media_id uuid NOT NULL,
  source_image_id uuid CHECK (source_image_id IS NULL OR kind = 'video'),
  source_kind text GENERATED ALWAYS AS (CASE WHEN source_image_id IS NOT NULL THEN 'image' END) STORED,
  PRIMARY KEY (project_id, episode_id, shot_id, id),
  UNIQUE (project_id, episode_id, shot_id, kind, id),
  UNIQUE (project_id, episode_id, shot_id, job_id, media_id),
  FOREIGN KEY (project_id, episode_id, shot_id, job_id, kind, job_state)
    REFERENCES generation_jobs(project_id, episode_id, shot_id, id, kind, state),
  FOREIGN KEY (project_id, media_id, kind) REFERENCES media_files(project_id, id, kind),
  FOREIGN KEY (project_id, episode_id, shot_id, source_kind, source_image_id)
    REFERENCES shot_candidates(project_id, episode_id, shot_id, kind, id)
);

CREATE TABLE shot_selection_events (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  shot_id uuid NOT NULL,
  kind text NOT NULL,
  id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  selected_by uuid NOT NULL REFERENCES accounts(id),
  selected_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, episode_id, shot_id, kind, id),
  FOREIGN KEY (project_id, episode_id, shot_id, kind, candidate_id)
    REFERENCES shot_candidates(project_id, episode_id, shot_id, kind, id)
);

CREATE TABLE shot_selections (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  shot_id uuid NOT NULL,
  kind text NOT NULL,
  selection_id uuid NOT NULL,
  PRIMARY KEY (project_id, episode_id, shot_id, kind),
  FOREIGN KEY (project_id, episode_id, shot_id, kind, selection_id) REFERENCES shot_selection_events
);

CREATE TABLE agent_runs (
  project_id uuid NOT NULL,
  id uuid NOT NULL,
  episode_id uuid NOT NULL,
  script_id uuid NOT NULL,
  script_version_id uuid,
  requested_by uuid NOT NULL REFERENCES accounts(id),
  workflow_version integer NOT NULL CHECK (workflow_version > 0),
  idempotency_key uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, id),
  UNIQUE (project_id, idempotency_key),
  FOREIGN KEY (project_id, episode_id, script_id) REFERENCES scripts,
  FOREIGN KEY (project_id, episode_id, script_id, script_version_id)
    REFERENCES script_versions(project_id, episode_id, script_id, id)
);

CREATE TABLE agent_tasks (
  project_id uuid NOT NULL,
  run_id uuid NOT NULL,
  id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('writer', 'asset', 'storyboard', 'reviewer', 'director')),
  step_key text NOT NULL,
  state text NOT NULL CHECK (state IN ('pending', 'ready', 'running', 'awaiting_approval', 'succeeded', 'failed', 'cancelled', 'superseded')),
  PRIMARY KEY (project_id, run_id, id),
  UNIQUE (project_id, run_id, step_key),
  FOREIGN KEY (project_id, run_id) REFERENCES agent_runs
);

CREATE TABLE agent_task_dependencies (
  project_id uuid NOT NULL,
  run_id uuid NOT NULL,
  task_id uuid NOT NULL,
  upstream_task_id uuid NOT NULL CHECK (upstream_task_id <> task_id),
  requires_approval boolean NOT NULL DEFAULT true,
  PRIMARY KEY (project_id, run_id, task_id, upstream_task_id),
  UNIQUE (project_id, run_id, task_id, upstream_task_id, requires_approval),
  FOREIGN KEY (project_id, run_id, task_id) REFERENCES agent_tasks,
  FOREIGN KEY (project_id, run_id, upstream_task_id) REFERENCES agent_tasks
);

CREATE TABLE agent_attempts (
  project_id uuid NOT NULL,
  run_id uuid NOT NULL,
  task_id uuid NOT NULL,
  number integer NOT NULL CHECK (number > 0),
  state text NOT NULL CHECK (state IN ('running', 'succeeded', 'failed', 'cancelled', 'expired')),
  lease_token uuid NOT NULL UNIQUE,
  lease_expires_at timestamptz NOT NULL,
  failure_code text,
  PRIMARY KEY (project_id, run_id, task_id, number),
  UNIQUE (project_id, run_id, task_id, number, state),
  FOREIGN KEY (project_id, run_id, task_id) REFERENCES agent_tasks
);
CREATE UNIQUE INDEX agent_attempts_active_idx
  ON agent_attempts (project_id, run_id, task_id) WHERE state = 'running';

CREATE TABLE agent_artifacts (
  project_id uuid NOT NULL,
  run_id uuid NOT NULL,
  producer_task_id uuid NOT NULL,
  attempt_number integer NOT NULL,
  producer_state text GENERATED ALWAYS AS ('succeeded') STORED,
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('script_proposal', 'asset_plan', 'shot_plan', 'review_report')),
  schema_version integer NOT NULL CHECK (schema_version > 0),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, run_id, id),
  UNIQUE (project_id, run_id, producer_task_id, id),
  FOREIGN KEY (project_id, run_id, producer_task_id, attempt_number, producer_state)
    REFERENCES agent_attempts(project_id, run_id, task_id, number, state)
);

CREATE TABLE review_decisions (
  project_id uuid NOT NULL,
  run_id uuid NOT NULL,
  artifact_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  account_id uuid NOT NULL REFERENCES accounts(id),
  decided_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, run_id, artifact_id),
  UNIQUE (project_id, run_id, artifact_id, decision),
  FOREIGN KEY (project_id, run_id, artifact_id) REFERENCES agent_artifacts
);

CREATE TABLE agent_task_inputs (
  project_id uuid NOT NULL,
  run_id uuid NOT NULL,
  task_id uuid NOT NULL,
  upstream_task_id uuid NOT NULL,
  artifact_id uuid NOT NULL,
  requires_approval boolean NOT NULL DEFAULT true,
  approval_decision text GENERATED ALWAYS AS (CASE WHEN requires_approval THEN 'approved' END) STORED,
  PRIMARY KEY (project_id, run_id, task_id, artifact_id),
  FOREIGN KEY (project_id, run_id, task_id, upstream_task_id, requires_approval)
    REFERENCES agent_task_dependencies(project_id, run_id, task_id, upstream_task_id, requires_approval),
  FOREIGN KEY (project_id, run_id, upstream_task_id, artifact_id)
    REFERENCES agent_artifacts(project_id, run_id, producer_task_id, id),
  FOREIGN KEY (project_id, run_id, artifact_id, approval_decision)
    REFERENCES review_decisions(project_id, run_id, artifact_id, decision)
);

CREATE TABLE audit_events (
  project_id uuid NOT NULL REFERENCES projects(id),
  id uuid NOT NULL,
  account_id uuid NOT NULL REFERENCES accounts(id),
  action text NOT NULL,
  subject_id uuid NOT NULL,
  facts jsonb NOT NULL CHECK (jsonb_typeof(facts) = 'object'),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, id)
);
CREATE INDEX audit_events_project_time_idx ON audit_events (project_id, occurred_at DESC);

CREATE FUNCTION reject_immutable_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Create a new version instead of updating this record';
END;
$$;

DO $$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY[
    'scripts', 'script_versions', 'script_approvals', 'scenes', 'media_files',
    'asset_versions', 'asset_media_links', 'asset_approvals', 'shot_revisions', 'shot_asset_bindings',
    'story_events', 'state_snapshots', 'generation_manifests', 'shot_candidates', 'shot_selection_events',
    'agent_task_dependencies', 'agent_artifacts', 'agent_task_inputs', 'review_decisions', 'audit_events'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER immutable_record BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION reject_immutable_update()',
      relation
    );
  END LOOP;
END;
$$;

