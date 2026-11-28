CREATE TABLE manju_domain.short_film_briefs (
  project_id uuid PRIMARY KEY REFERENCES manju_domain.projects(id),
  source_mode text NOT NULL CHECK (source_mode IN ('idea', 'import')),
  source_text text NOT NULL CHECK (
    char_length(btrim(source_text)) > 0
    AND char_length(source_text) <= CASE WHEN source_mode = 'idea' THEN 8000 ELSE 80000 END
  ),
  synopsis text NOT NULL CHECK (char_length(btrim(synopsis)) BETWEEN 1 AND 4000),
  duration_seconds integer NOT NULL CHECK (duration_seconds BETWEEN 15 AND 180),
  aspect text NOT NULL CHECK (aspect IN ('9:16', '16:9', '1:1')),
  visual_style text NOT NULL CHECK (char_length(btrim(visual_style)) BETWEEN 1 AND 160),
  confirmed_at timestamptz,
  last_export_plan_hash text CHECK (last_export_plan_hash ~ '^[a-f0-9]{64}$'),
  last_exported_at timestamptz,
  CHECK ((last_export_plan_hash IS NULL) = (last_exported_at IS NULL))
);
