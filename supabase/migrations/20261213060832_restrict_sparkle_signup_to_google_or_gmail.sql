CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_username text;
  v_referral_username text;
  v_referrer_id uuid;
  v_first_name text;
  v_last_name text;
  v_provider text;
BEGIN
  v_username := lower(btrim(coalesce(new.raw_user_meta_data ->> 'username', '')));
  v_referral_username := lower(btrim(coalesce(new.raw_user_meta_data ->> 'referral_username', '')));
  v_first_name := nullif(btrim(new.raw_user_meta_data ->> 'first_name'), '');
  v_last_name := nullif(btrim(new.raw_user_meta_data ->> 'last_name'), '');
  v_provider := lower(coalesce(new.raw_app_meta_data ->> 'provider', ''));

  -- Allow Google OAuth registrations, or email/password registrations using Gmail.
  -- Provider comes from Supabase app metadata, not user-editable profile metadata.
  IF v_provider <> 'google'
     AND lower(split_part(coalesce(new.email, ''), '@', 2)) <> 'gmail.com' THEN
    RAISE EXCEPTION 'Only Google sign-in or a Gmail address is allowed to create a Sparkle account.';
  END IF;

  -- Google OAuth users may not have a Sparkle username at auth-user creation.
  -- Give them a temporary unique username; they choose their real one in the
  -- profile completion screen. Normal email/password signup remains unchanged.
  IF v_username !~ '^[a-z0-9_]{3,24}$' THEN
    IF v_provider = 'google' THEN
      v_username := 'g' || substr(replace(new.id::text, '-', ''), 1, 11);
      v_referral_username := '';
    ELSE
      RAISE EXCEPTION 'Username is required and must be 3-24 characters using letters, numbers, or underscores.';
    END IF;
  END IF;

  IF v_referral_username <> '' THEN
    SELECT p.id INTO v_referrer_id
    FROM public.profiles p
    WHERE lower(p.username) = v_referral_username
       OR lower(p.referral_code) = v_referral_username
    LIMIT 1;

    IF v_referrer_id IS NULL THEN
      RAISE EXCEPTION 'That referral username was not found. Check the link or leave the referral field blank.';
    END IF;

    IF v_referrer_id = new.id THEN
      RAISE EXCEPTION 'You cannot use your own username as a referral.';
    END IF;
  END IF;

  INSERT INTO public.profiles
    (id, email, username, referral_code, first_name, last_name, full_name, phone, referred_by)
  VALUES
    (new.id,
     new.email,
     v_username,
     v_username,
     v_first_name,
     v_last_name,
     nullif(btrim(concat_ws(' ', v_first_name, v_last_name)), ''),
     nullif(btrim(new.raw_user_meta_data ->> 'phone'), ''),
     v_referrer_id);

  INSERT INTO public.wallets (user_id, balance)
  VALUES (new.id, 0)
  ON CONFLICT (user_id) DO NOTHING;

  RETURN new;
END;
$function$;
