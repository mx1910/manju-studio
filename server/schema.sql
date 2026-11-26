CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE,
  display_name text NOT NULL,
  password_salt text NOT NULL,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_scheme text NOT NULL DEFAULT 'scrypt-v1'
  CHECK (password_scheme IN ('scrypt-v1', 'scrypt-v2'));

CREATE TABLE IF NOT EXISTS sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_expires_at_idx ON sessions (expires_at);

CREATE TABLE IF NOT EXISTS projects (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL,
  revision integer NOT NULL DEFAULT 0,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS projects_owner_updated_idx ON projects (owner_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS project_media (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  id uuid NOT NULL,
  mime text NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/webp')),
  content bytea NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 5242880),
  PRIMARY KEY (project_id, id)
);

CREATE TABLE IF NOT EXISTS project_media_transfers (
  project_id uuid NOT NULL,
  media_id uuid NOT NULL,
  target_id text NOT NULL CHECK (target_id ~ '^[a-f0-9]{64}$'),
  object_key text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'stored')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  stored_at timestamptz,
  PRIMARY KEY (project_id, media_id, target_id),
  UNIQUE (target_id, object_key),
  CHECK ((status = 'stored') = (stored_at IS NOT NULL)),
  FOREIGN KEY (project_id, media_id) REFERENCES project_media(project_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS project_media_transfer_pending_idx
  ON project_media_transfers (target_id, next_attempt_at) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS shot_previews (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  id uuid NOT NULL,
  shot_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision BETWEEN 1 AND 20),
  content bytea NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 65536),
  PRIMARY KEY (project_id, id),
  UNIQUE (project_id, shot_id, revision)
);
