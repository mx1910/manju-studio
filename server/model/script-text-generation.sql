CREATE TABLE manju_domain.script_draft_writers (
  project_id uuid NOT NULL,
  run_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('local', 'provider')),
  PRIMARY KEY (project_id, run_id),
  FOREIGN KEY (project_id, run_id) REFERENCES manju_domain.agent_runs
);

CREATE TABLE manju_domain.script_text_generation (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  version_id uuid NOT NULL,
  model_id text NOT NULL CHECK (length(model_id) BETWEEN 1 AND 128),
  total_tokens bigint CHECK (total_tokens >= 0 AND total_tokens <= 9007199254740991),
  PRIMARY KEY (project_id, episode_id, version_id),
  FOREIGN KEY (project_id, episode_id, version_id) REFERENCES manju_domain.script_versions
);

CREATE TABLE manju_domain.script_model_rewrite_results (
  project_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  run_id uuid NOT NULL,
  version_id uuid NOT NULL,
  PRIMARY KEY (project_id, run_id),
  FOREIGN KEY (project_id, run_id) REFERENCES manju_domain.agent_runs,
  FOREIGN KEY (project_id, episode_id, version_id) REFERENCES manju_domain.script_versions
);
