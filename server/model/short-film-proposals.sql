CREATE TABLE manju_domain.short_film_proposals (
  project_id uuid NOT NULL REFERENCES manju_domain.short_film_briefs,
  request_id uuid NOT NULL,
  input_revision integer NOT NULL CHECK (input_revision >= 0),
  instruction_hash text NOT NULL CHECK (instruction_hash ~ '^[0-9a-f]{64}$'),
  lease_token uuid NOT NULL,
  lease_until timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('running', 'failed', 'succeeded')),
  model_id text CHECK (length(model_id) BETWEEN 1 AND 128),
  total_tokens bigint CHECK (total_tokens >= 0 AND total_tokens <= 9007199254740991),
  completed_at timestamptz,
  CHECK ((state = 'succeeded') = (model_id IS NOT NULL AND completed_at IS NOT NULL)),
  PRIMARY KEY (project_id, request_id)
);

CREATE INDEX short_film_proposals_recent_idx
  ON manju_domain.short_film_proposals (project_id, completed_at DESC)
  WHERE state = 'succeeded';
