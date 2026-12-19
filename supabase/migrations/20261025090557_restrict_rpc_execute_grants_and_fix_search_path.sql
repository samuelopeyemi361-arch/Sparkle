ALTER FUNCTION public.sparkle_check_signup(text, text) SET search_path = pg_catalog, public;
ALTER FUNCTION public.sparkle_count_referred_users() SET search_path = pg_catalog, public;
REVOKE ALL ON FUNCTION public.sparkle_check_signup(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sparkle_check_signup(text, text) TO anon;
REVOKE ALL ON FUNCTION public.sparkle_count_referred_users() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sparkle_count_referred_users() TO authenticated;
