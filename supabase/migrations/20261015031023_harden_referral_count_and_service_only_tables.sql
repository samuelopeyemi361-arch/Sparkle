CREATE OR REPLACE FUNCTION public.sparkle_count_referred_users()
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;
  RETURN (
    SELECT count(*)::integer
    FROM public.profiles
    WHERE referred_by = auth.uid()
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sparkle_count_referred_users() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sparkle_count_referred_users() TO authenticated, service_role;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'sparkle_admin_audit_logs',
    'sparkle_fleexa_smsotp_orders',
    'sparkle_recharge_pin_orders',
    'sparkle_transaction_pins'
  ] LOOP
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR ALL TO anon, authenticated USING (false) WITH CHECK (false)',
      'deny_client_access_' || t, t
    );
  END LOOP;
END
$$;
