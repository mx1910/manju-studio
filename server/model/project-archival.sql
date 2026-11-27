ALTER TABLE public.projects ADD COLUMN archived_at timestamptz;

CREATE INDEX projects_owner_archival_idx
  ON public.projects (owner_id, (archived_at IS NOT NULL), updated_at DESC, id DESC);
