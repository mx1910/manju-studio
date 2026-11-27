ALTER TABLE manju_domain.shot_selection_events
  ADD COLUMN action text NOT NULL DEFAULT 'approve' CHECK (action IN ('approve', 'rollback')),
  ADD COLUMN previous_selection_id uuid,
  ADD CONSTRAINT shot_selection_rollback_has_previous CHECK (action <> 'rollback' OR previous_selection_id IS NOT NULL),
  ADD CONSTRAINT shot_selection_previous_fk
    FOREIGN KEY (project_id, episode_id, shot_id, kind, previous_selection_id)
    REFERENCES manju_domain.shot_selection_events (project_id, episode_id, shot_id, kind, id);

CREATE INDEX shot_selection_candidate_history_idx
  ON manju_domain.shot_selection_events (project_id, episode_id, shot_id, kind, candidate_id);
