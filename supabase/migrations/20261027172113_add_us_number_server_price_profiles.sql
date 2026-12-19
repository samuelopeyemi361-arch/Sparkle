
CREATE OR REPLACE FUNCTION public.sparkle_reserve_sms_otp_server(
  p_user_id uuid,
  p_request_id text,
  p_service_name text,
  p_country text,
  p_provider_cost numeric,
  p_server_id text,
  p_markup_percent numeric
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_balance numeric(12,2);
  v_cost numeric(12,2);
  v_amount numeric(12,2);
  v_tx uuid;
  v_expected_markup numeric;
  v_existing public.sparkle_sms_otp_orders%rowtype;
BEGIN
  IF p_user_id IS NULL
     OR p_request_id IS NULL
     OR length(trim(p_request_id)) = 0
     OR length(p_request_id) > 120
     OR p_service_name IS NULL
     OR length(trim(p_service_name)) = 0
     OR p_country IS NULL
     OR p_provider_cost IS NULL
     OR p_provider_cost <= 0 THEN
    RAISE EXCEPTION 'Invalid US number purchase details';
  END IF;

  v_expected_markup := CASE lower(trim(p_server_id))
    WHEN 'server1' THEN 75
    WHEN 'server2' THEN 60
    WHEN 'server3' THEN 95
    ELSE NULL
  END;

  IF v_expected_markup IS NULL OR p_markup_percent IS DISTINCT FROM v_expected_markup THEN
    RAISE EXCEPTION 'Invalid US number pricing profile';
  END IF;

  v_cost := round(p_provider_cost, 2);
  v_amount := round(v_cost * (1 + v_expected_markup / 100), 2);

  IF v_cost <= 0 OR v_amount <= 0 THEN
    RAISE EXCEPTION 'Invalid US number price';
  END IF;

  SELECT * INTO v_existing
  FROM public.sparkle_sms_otp_orders
  WHERE request_id = p_request_id;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'success', false,
      'message', 'Request already exists',
      'status', v_existing.status
    );
  END IF;

  SELECT balance INTO v_balance
  FROM public.wallets
  WHERE user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND OR v_balance IS NULL THEN
    RAISE EXCEPTION 'Wallet not found';
  END IF;

  IF v_balance < v_amount THEN
    RAISE EXCEPTION 'Insufficient wallet balance';
  END IF;

  INSERT INTO public.sparkle_sms_otp_orders (
    user_id, request_id, service_name, country, amount, provider_cost, status
  ) VALUES (
    p_user_id, trim(p_request_id), trim(p_service_name), trim(p_country),
    v_amount, v_cost, 'pending'
  );

  UPDATE public.wallets
  SET balance = balance - v_amount, updated_at = now()
  WHERE user_id = p_user_id;

  INSERT INTO public.wallet_transactions (
    user_id, type, amount, service, reference, status, metadata
  ) VALUES (
    p_user_id, 'debit', v_amount, 'sms_otp', p_request_id, 'pending',
    jsonb_build_object(
      'service_name', trim(p_service_name),
      'country', trim(p_country),
      'provider_cost', v_cost,
      'markup_percent', v_expected_markup,
      'server_id', lower(trim(p_server_id))
    )
  ) RETURNING id INTO v_tx;

  UPDATE public.sparkle_sms_otp_orders
  SET wallet_transaction_id = v_tx, updated_at = now()
  WHERE request_id = p_request_id;

  RETURN jsonb_build_object(
    'success', true,
    'status', 'pending',
    'request_id', p_request_id,
    'amount', v_amount,
    'server_id', lower(trim(p_server_id))
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sparkle_reserve_sms_otp_server(uuid, text, text, text, numeric, text, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sparkle_reserve_sms_otp_server(uuid, text, text, text, numeric, text, numeric) TO service_role;
