ALTER TABLE manju_domain.story_events ADD COLUMN request_id uuid;
CREATE UNIQUE INDEX story_events_request_idx
  ON manju_domain.story_events (project_id, episode_id, script_version_id, request_id)
  WHERE request_id IS NOT NULL;

ALTER TABLE manju_domain.state_snapshots
  ADD COLUMN scene_id uuid,
  ADD COLUMN applied_sequences integer[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT state_snapshot_scene_scope FOREIGN KEY (project_id, episode_id, script_version_id, scene_id)
    REFERENCES manju_domain.scenes,
  ADD CONSTRAINT state_snapshot_sequence_check CHECK (
    scene_id IS NULL OR through_sequence IS NOT DISTINCT FROM applied_sequences[cardinality(applied_sequences)]
  );
CREATE UNIQUE INDEX state_snapshot_scene_hash_idx
  ON manju_domain.state_snapshots (project_id, episode_id, script_version_id, scene_id, sha256)
  WHERE scene_id IS NOT NULL;
