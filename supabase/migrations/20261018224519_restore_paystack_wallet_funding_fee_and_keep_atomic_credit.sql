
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
  v_gross numeric(14,2);
  v_fee_percent numeric(5,2);
  v_fee numeric(14,2);
  v_net numeric(14,2);
  v_transaction_id uuid;
  v_existing public.wallet_transactions%rowtype;
  v_metadata jsonb;
BEGIN
  IF p_user_id IS NULL
     OR coalesce(trim(p_reference), '') = ''
     OR length(trim(p_reference)) < 6
     OR length(trim(p_reference)) > 120
     OR p_gross_amount IS NULL THEN
    RAISE EXCEPTION 'Invalid Paystack funding parameters';
  END IF;

  v_gross := round(p_gross_amount, 2);
  IF v_gross < 100 OR v_gross > 10000000 THEN
    RAISE EXCEPTION 'Deposit must be between NGN 100 and NGN 10,000,000';
  END IF;

  -- Keep Sparkle's existing funding-fee rule: 3% below NGN 20,000; 2% at/above it.
  v_fee_percent := CASE WHEN v_gross < 20000 THEN 3.00 ELSE 2.00 END;
  v_fee := round(v_gross * v_fee_percent / 100, 2);
  v_net := v_gross - v_fee;

  -- Serialize wallet funding for this user and protect the balance update.
  PERFORM 1 FROM public.wallets WHERE user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Wallet not found for Paystack funding';
  END IF;

  -- Reference uniqueness prevents a Paystack retry from crediting twice.
  SELECT * INTO v_existing
  FROM public.wallet_transactions
  WHERE reference = trim(p_reference)
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.user_id = p_user_id
       AND v_existing.service = 'Paystack Wallet Funding'
       AND lower(v_existing.type) IN ('credit', 'deposit')
       AND lower(v_existing.status) IN ('successful', 'success') THEN
      RETURN jsonb_build_object(
        'processed', false,
        'duplicate', true,
        'status', 'already_processed',
        'transaction_id', v_existing.id
      );
    END IF;

    RETURN jsonb_build_object(
      'processed', false,
      'duplicate', true,
      'conflict', true,
      'status', 'reference_conflict'
    );
  END IF;

  v_metadata := coalesce(p_metadata, '{}'::jsonb) ||
    jsonb_build_object(
      'provider', 'paystack',
      'source', 'paystack_webhook',
      'currency', 'NGN',
      'gross_amount', v_gross,
      'sparkle_bank_fee_percent', v_fee_percent,
      'bank_fee', v_fee,
      'sparkle_bank_fee_amount', v_fee,
      'net_amount', v_net,
      'net_credited_amount', v_net,
      'fee_amount', v_fee,
      'fee_percent', v_fee_percent,
      'receipt_ready', true
    );

  INSERT INTO public.wallet_transactions
    (user_id, type, amount, service, reference, status, metadata)
  VALUES
    (p_user_id, 'credit', v_net, 'Paystack Wallet Funding',
     trim(p_reference), 'successful', v_metadata)
  ON CONFLICT (reference) DO NOTHING
  RETURNING id INTO v_transaction_id;

  IF v_transaction_id IS NULL THEN
    SELECT * INTO v_existing
    FROM public.wallet_transactions
    WHERE reference = trim(p_reference)
    FOR UPDATE;

    IF FOUND
       AND v_existing.user_id = p_user_id
       AND v_existing.service = 'Paystack Wallet Funding'
       AND lower(v_existing.type) IN ('credit', 'deposit')
       AND lower(v_existing.status) IN ('successful', 'success') THEN
      RETURN jsonb_build_object(
        'processed', false,
        'duplicate', true,
        'status', 'already_processed',
        'transaction_id', v_existing.id
      );
    END IF;

    RETURN jsonb_build_object(
      'processed', false,
      'duplicate', true,
      'conflict', true,
      'status', 'reference_conflict'
    );
  END IF;

  UPDATE public.wallets
  SET balance = coalesce(balance, 0) + v_net,
      updated_at = now()
  WHERE user_id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Wallet update failed; transaction rolled back';
  END IF;

  RETURN jsonb_build_object(
    'processed', true,
    'duplicate', false,
    'status', 'credited',
    'gross_amount', v_gross,
    'fee_percent', v_fee_percent,
    'fee_amount', v_fee,
    'net_amount', v_net,
    'transaction_id', v_transaction_id
  );
END;
$function$;
