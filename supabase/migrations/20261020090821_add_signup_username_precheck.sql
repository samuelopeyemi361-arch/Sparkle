create or replace function public.sparkle_check_signup(
  p_username text,
  p_referral_username text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $function$
declare
  v_username text := lower(btrim(coalesce(p_username, '')));
  v_referral_username text := lower(btrim(coalesce(p_referral_username, '')));
  v_referrer_id uuid;
begin
  if v_username !~ '^[a-z0-9_]{3,24}$' then
    return jsonb_build_object('available', false, 'reason', 'invalid_username');
  end if;

  -- Username and referral code share the same customer-facing identifier.
  -- Check both to prevent the auth trigger from failing on a unique index.
  if exists (
    select 1 from public.profiles p
    where lower(coalesce(p.username, '')) = v_username
       or lower(coalesce(p.referral_code, '')) = v_username
  ) then
    return jsonb_build_object('available', false, 'reason', 'username_taken');
  end if;

  if v_referral_username <> '' then
    if v_referral_username = v_username then
      return jsonb_build_object('available', false, 'reason', 'self_referral');
    end if;

    select p.id
      into v_referrer_id
    from public.profiles p
    where lower(coalesce(p.username, '')) = v_referral_username
       or lower(coalesce(p.referral_code, '')) = v_referral_username
    order by case
      when lower(coalesce(p.username, '')) = v_referral_username then 0
      else 1
    end
    limit 1;

    if v_referrer_id is null then
      return jsonb_build_object('available', false, 'reason', 'referral_not_found');
    end if;
  end if;

  return jsonb_build_object('available', true, 'reason', 'available');
end;
$function$;

revoke all on function public.sparkle_check_signup(text, text) from public;
grant execute on function public.sparkle_check_signup(text, text) to anon, authenticated;
