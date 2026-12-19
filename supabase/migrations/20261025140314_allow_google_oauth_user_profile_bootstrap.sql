CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
declare
  v_username text;
  v_referral_username text;
  v_referrer_id uuid;
  v_first_name text;
  v_last_name text;
  v_provider text;
begin
  v_username := lower(btrim(coalesce(new.raw_user_meta_data ->> 'username', '')));
  v_referral_username := lower(btrim(coalesce(new.raw_user_meta_data ->> 'referral_username', '')));
  v_first_name := nullif(btrim(new.raw_user_meta_data ->> 'first_name'), '');
  v_last_name := nullif(btrim(new.raw_user_meta_data ->> 'last_name'), '');
  v_provider := lower(coalesce(new.raw_app_meta_data ->> 'provider', ''));

  -- Google OAuth users may not have a Sparkle username at auth-user creation.
  -- Give them a temporary unique username; they choose their real one in the
  -- profile completion screen. Normal email/password signup remains unchanged.
  if v_username !~ '^[a-z0-9_]{3,24}$' then
    if v_provider = 'google' then
      v_username := 'g' || substr(replace(new.id::text, '-', ''), 1, 11);
      v_referral_username := '';
    else
      raise exception 'Username is required and must be 3-24 characters using letters, numbers, or underscores.';
    end if;
  end if;

  if v_referral_username <> '' then
    select p.id into v_referrer_id
    from public.profiles p
    where lower(p.username) = v_referral_username
       or lower(p.referral_code) = v_referral_username
    limit 1;

    if v_referrer_id is null then
      raise exception 'That referral username was not found. Check the link or leave the referral field blank.';
    end if;

    if v_referrer_id = new.id then
      raise exception 'You cannot use your own username as a referral.';
    end if;
  end if;

  insert into public.profiles
    (id, email, username, referral_code, first_name, last_name, full_name, phone, referred_by)
  values
    (new.id,
     new.email,
     v_username,
     v_username,
     v_first_name,
     v_last_name,
     nullif(btrim(concat_ws(' ', v_first_name, v_last_name)), ''),
     nullif(btrim(new.raw_user_meta_data ->> 'phone'), ''),
     v_referrer_id);

  insert into public.wallets (user_id, balance)
  values (new.id, 0)
  on conflict (user_id) do nothing;

  return new;
end;
$function$;
