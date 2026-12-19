CREATE OR REPLACE FUNCTION public.sparkle_paystack_credit_deposit(
  p_user_id uuid,
  p_reference text,
  p_gross_amount numeric,
  p_paid_at timestamptz DEFAULT NULL,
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
  v_fee_percent numeric(5,2);
  v_fee numeric(14,2);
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

  -- Preserve Sparkle's deposit-fee rule: 3% up to ₦20,000; 2% above ₦20,000.
  v_fee_percent := CASE WHEN v_gross <= 20000 THEN 3.00 ELSE 2.00 END;
  v_fee := round(v_gross * v_fee_percent / 100.00, 2);
  v_net := round(v_gross - v_fee, 2);
  IF v_net <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Deposit net amount is invalid.');
  END IF;

  -- Fast duplicate/conflict detection. The unique reference index is the final race guard.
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

  -- Lock the destination wallet and re-check the reference after waiting, avoiding concurrent duplicate credits.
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

  -- Insert the unique ledger row and update the wallet in one database transaction.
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
    'fee_percent', v_fee_percent,
    'fee_amount', v_fee,
    'credited_amount', v_net
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sparkle_paystack_credit_deposit(uuid, text, numeric, timestamptz, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sparkle_paystack_credit_deposit(uuid, text, numeric, timestamptz, jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.sparkle_paystack_credit_deposit(uuid, text, numeric, timestamptz, jsonb) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.sparkle_paystack_credit_deposit(uuid, text, numeric, timestamptz, jsonb) TO service_role;
