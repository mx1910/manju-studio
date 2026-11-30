ALTER TABLE manju_domain.short_film_briefs
  ADD COLUMN shot_mode text NOT NULL DEFAULT 'auto' CHECK (shot_mode IN ('auto', 'scene')),
  ADD COLUMN reference_media_id uuid,
  ADD FOREIGN KEY (project_id, reference_media_id) REFERENCES public.project_media (project_id, id);
