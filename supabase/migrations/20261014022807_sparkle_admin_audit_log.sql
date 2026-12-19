
CREATE TABLE IF NOT EXISTS public.sparkle_admin_audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id uuid NOT NULL REFERENCES auth.users(id),
  action text NOT NULL,
  target_user_id uuid REFERENCES auth.users(id),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.sparkle_admin_audit_logs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.sparkle_admin_audit_logs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.sparkle_admin_audit_logs TO service_role;
