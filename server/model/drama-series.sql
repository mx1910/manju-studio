CREATE TABLE manju_domain.drama_series (
  series_id uuid PRIMARY KEY REFERENCES manju_domain.projects(id) DEFERRABLE INITIALLY DEFERRED,
  owner_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  source_mode text NOT NULL CHECK (source_mode IN ('idea', 'import')),
  source_text text NOT NULL CHECK (
    char_length(btrim(source_text)) > 0
    AND char_length(source_text) <= CASE WHEN source_mode = 'idea' THEN 8000 ELSE 80000 END
  ),
  episode_count integer NOT NULL CHECK (episode_count BETWEEN 2 AND 20),
  duration_seconds integer NOT NULL CHECK (duration_seconds BETWEEN 15 AND 180),
  aspect text NOT NULL CHECK (aspect IN ('9:16', '16:9', '1:1')),
  visual_style text NOT NULL CHECK (char_length(btrim(visual_style)) BETWEEN 1 AND 160),
  genre text NOT NULL CHECK (char_length(genre) <= 120),
  audience text NOT NULL CHECK (char_length(audience) <= 160),
  synopsis text NOT NULL CHECK (char_length(synopsis) <= 4000),
  world text NOT NULL CHECK (char_length(world) <= 4000),
  characters text NOT NULL CHECK (char_length(characters) <= 4000),
  confirmed_at timestamptz,
  UNIQUE (owner_id, request_id)
);

CREATE TABLE manju_domain.drama_series_episodes (
  series_id uuid NOT NULL REFERENCES manju_domain.drama_series(series_id) ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 20),
  title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 120),
  synopsis text NOT NULL CHECK (char_length(synopsis) <= 4000),
  source_text text NOT NULL CHECK (char_length(source_text) <= 80000),
  project_id uuid UNIQUE REFERENCES manju_domain.projects(id),
  PRIMARY KEY (series_id, ordinal),
  CHECK (project_id IS NULL OR project_id <> series_id)
);
