CREATE TABLE public.generated_video_files (
  project_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text GENERATED ALWAYS AS ('video') STORED,
  content bytea NOT NULL CHECK (octet_length(content) BETWEEN 16 AND 16777216),
  PRIMARY KEY (project_id, id),
  FOREIGN KEY (project_id, id, kind) REFERENCES manju_domain.media_files (project_id, id, kind) ON DELETE CASCADE
);

CREATE TRIGGER immutable_record BEFORE UPDATE ON public.generated_video_files
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();
