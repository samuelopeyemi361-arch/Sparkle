
create or replace function public.sparkle_check_number_worker_token(p_token text)
returns boolean
language plpgsql
stable
security definer
set search_path = pg_catalog
as $function$
declare
  v_secret text;
  v_diff integer := 0;
  i integer;
begin
  if p_token is null or p_token = '' then
    return false;
  end if;

  select s.decrypted_secret
    into v_secret
  from vault.decrypted_secrets s
  where s.name = 'sparkle_number_worker_token'
  limit 1;

  if v_secret is null or length(v_secret) <> length(p_token) then
    return false;
  end if;

  -- Constant-time comparison of the internal cron token.
  for i in 1..length(v_secret) loop
    v_diff := v_diff | (ascii(substr(v_secret, i, 1)) # ascii(substr(p_token, i, 1)));
  end loop;

  return v_diff = 0;
end;
$function$;

revoke all on function public.sparkle_check_number_worker_token(text) from public, anon, authenticated;
grant execute on function public.sparkle_check_number_worker_token(text) to service_role;
