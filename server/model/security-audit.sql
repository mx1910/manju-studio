CREATE TABLE public.security_audit_events (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id uuid REFERENCES public.users(id),
  action text NOT NULL CHECK (action IN (
    'auth.registered', 'auth.login_succeeded', 'auth.login_failed', 'auth.logged_out', 'project.access_denied'
  )),
  subject_id uuid,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (
    (action = 'auth.login_failed' AND account_id IS NULL AND subject_id IS NULL)
    OR (action = 'project.access_denied' AND account_id IS NOT NULL AND subject_id IS NOT NULL)
    OR (action IN ('auth.registered', 'auth.login_succeeded', 'auth.logged_out') AND account_id IS NOT NULL AND subject_id IS NULL)
  )
);
CREATE INDEX security_audit_events_time_idx ON public.security_audit_events (occurred_at DESC);
CREATE TRIGGER immutable_record BEFORE UPDATE ON public.security_audit_events
  FOR EACH ROW EXECUTE FUNCTION manju_domain.reject_immutable_update();
