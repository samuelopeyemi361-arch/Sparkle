
CREATE OR REPLACE FUNCTION public.process_paystack_wallet_funding(
  p_user_id uuid,
  p_reference text,
  p_gross_amount numeric,
  p_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_fee numeric(12,2) := 0;
  v_net numeric(12,2);
  v_transaction_id uuid;
BEGIN
  IF p_user_id IS NULL OR COALESCE(trim(p_reference), '') = '' OR p_gross_amount IS NULL OR p_gross_amount <= 0 THEN
    RAISE EXCEPTION 'Invalid Paystack funding parameters';
  END IF;

  PERFORM 1 FROM public.wallets WHERE user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Wallet not found for Paystack funding';
  END IF;

  IF EXISTS (SELECT 1 FROM public.wallet_transactions WHERE reference = p_reference) THEN
    RETURN jsonb_build_object('processed', false, 'duplicate', true);
  END IF;

  -- No Sparkle deposit fee: credit the full verified amount.
  v_net := round(p_gross_amount, 2);

  INSERT INTO public.wallet_transactions
    (user_id, type, amount, service, reference, status, metadata)
  VALUES
    (p_user_id, 'credit', v_net, 'Paystack Wallet Funding', p_reference, 'successful',
     COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object(
       'gross_amount', p_gross_amount,
       'bank_fee', 0,
       'net_amount', v_net,
       'provider', 'paystack'
     ))
  ON CONFLICT (reference) DO NOTHING
  RETURNING id INTO v_transaction_id;

  IF v_transaction_id IS NULL THEN
    RETURN jsonb_build_object('processed', false, 'duplicate', true);
  END IF;

  UPDATE public.wallets
    SET balance = balance + v_net, updated_at = now()
    WHERE user_id = p_user_id;

  RETURN jsonb_build_object(
    'processed', true,
    'duplicate', false,
    'gross_amount', p_gross_amount,
    'fee', 0,
    'net_amount', v_net
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.sparkle_paystack_credit_deposit(
  p_user_id uuid,
  p_reference text,
  p_gross_amount numeric,
  p_paid_at timestamp with time zone DEFAULT NULL::timestamp with time zone,
  p_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_wallet public.wallets%rowtype;
  v_existing public.wallet_transactions%rowtype;
  v_gross numeric(14,2);
  v_fee_percent numeric(5,2) := 0;
  v_fee numeric(14,2) := 0;
  v_net numeric(14,2);
  v_metadata jsonb;
BEGIN
  IF p_user_id IS NULL
     OR p_reference IS NULL
     OR length(trim(p_reference)) < 6
     OR length(trim(p_reference)) > 120 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid Paystack reference.');
  END IF;

  v_gross := round(coalesce(p_gross_amount, 0), 2);
  IF v_gross <= 0 OR v_gross > 10000000 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid verified deposit amount.');
  END IF;

  -- No Sparkle deposit fee: net credited equals the verified gross amount.
  v_net := v_gross;

  SELECT * INTO v_existing
  FROM public.wallet_transactions
  WHERE reference = trim(p_reference)
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.user_id = p_user_id
       AND v_existing.service = 'Paystack Wallet Funding'
       AND v_existing.type = 'credit'
       AND v_existing.status = 'successful'
       AND round(v_existing.amount, 2) = v_net THEN
      RETURN jsonb_build_object(
        'success', true,
        'duplicate', true,
        'status', 'already_credited',
        'credited_amount', v_net,
        'gross_amount', v_gross
      );
    END IF;
    RETURN jsonb_build_object('success', false, 'error', 'Reference already exists with a conflicting transaction. No wallet credit was made.');
  END IF;

  SELECT * INTO v_wallet
  FROM public.wallets
  WHERE user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Destination wallet was not found. No credit was made.');
  END IF;

  SELECT * INTO v_existing
  FROM public.wallet_transactions
  WHERE reference = trim(p_reference)
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.user_id = p_user_id
       AND v_existing.service = 'Paystack Wallet Funding'
       AND v_existing.type = 'credit'
       AND v_existing.status = 'successful'
       AND round(v_existing.amount, 2) = v_net THEN
      RETURN jsonb_build_object(
        'success', true,
        'duplicate', true,
        'status', 'already_credited',
        'credited_amount', v_net,
        'gross_amount', v_gross
      );
    END IF;
    RETURN jsonb_build_object('success', false, 'error', 'Reference already exists with a conflicting transaction. No wallet credit was made.');
  END IF;

  v_metadata := coalesce(p_metadata, '{}'::jsonb)
    || jsonb_build_object(
      'source', 'paystack_webhook',
      'currency', 'NGN',
      'gross_amount', v_gross,
      'sparkle_bank_fee_percent', v_fee_percent,
      'sparkle_bank_fee_amount', v_fee,
      'net_credited_amount', v_net,
      'verified_paid_at', p_paid_at
    );

  INSERT INTO public.wallet_transactions
    (user_id, type, amount, service, reference, status, metadata)
  VALUES
    (p_user_id, 'credit', v_net, 'Paystack Wallet Funding', trim(p_reference), 'successful', v_metadata);

  UPDATE public.wallets
  SET balance = coalesce(balance, 0) + v_net,
      updated_at = now()
  WHERE user_id = p_user_id;

  RETURN jsonb_build_object(
    'success', true,
    'duplicate', false,
    'status', 'credited',
    'gross_amount', v_gross,
    'fee_percent', 0,
    'fee_amount', 0,
    'credited_amount', v_net
  );
END;
$function$;
