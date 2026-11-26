ALTER TABLE manju_domain.shot_review_issues
  ADD COLUMN candidate_id uuid,
  ADD CONSTRAINT shot_review_issue_candidate_fk
  FOREIGN KEY (project_id, episode_id, shot_id, candidate_id)
  REFERENCES manju_domain.shot_candidates (project_id, episode_id, shot_id, id);

CREATE INDEX shot_review_candidate_idx
  ON manju_domain.shot_review_issues (project_id, episode_id, shot_id, candidate_id)
  WHERE candidate_id IS NOT NULL;
