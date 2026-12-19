CREATE OR REPLACE FUNCTION public.sparkle_count_referred_users()
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public
AS $$ SELECT count(*)::integer FROM public.profiles WHERE referred_by = auth.uid(); $$;
REVOKE ALL ON FUNCTION public.sparkle_count_referred_users() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sparkle_count_referred_users() TO authenticated;
