CREATE TABLE manju_domain.project_starters (
  project_id uuid PRIMARY KEY REFERENCES manju_domain.projects(id) DEFERRABLE INITIALLY DEFERRED,
  account_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  mode text NOT NULL CHECK (mode IN ('agent', 'image', 'video')),
  request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  episode_id uuid,
  shot_id uuid,
  UNIQUE (account_id, request_id),
  CHECK ((mode = 'agent' AND episode_id IS NULL AND shot_id IS NULL)
      OR (mode IN ('image', 'video') AND episode_id IS NOT NULL AND shot_id IS NOT NULL)),
  FOREIGN KEY (project_id, episode_id, shot_id) REFERENCES manju_domain.shots DEFERRABLE INITIALLY DEFERRED
);
