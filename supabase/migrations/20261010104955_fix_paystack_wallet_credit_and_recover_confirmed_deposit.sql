CREATE OR REPLACE FUNCTION public.sparkle_credit_paystack_deposit(
  p_user_id uuid,
  p_amount numeric,
  p_reference text,
  p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_existing_id uuid;
BEGIN
  IF p_user_id IS NULL OR p_amount IS NULL OR p_amount <= 0 OR COALESCE(TRIM(p_reference), '') = '' THEN
    RAISE EXCEPTION 'Invalid deposit details';
  END IF;

  SELECT id INTO v_existing_id
  FROM public.wallet_transactions
  WHERE reference = p_reference
  LIMIT 1;

  IF v_existing_id IS NOT NULL THEN
    RETURN jsonb_build_object('success', true, 'duplicate', true);
  END IF;

  UPDATE public.wallets
  SET balance = balance + p_amount, updated_at = now()
  WHERE user_id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Wallet not found';
  END IF;

  INSERT INTO public.wallet_transactions
    (user_id, type, amount, service, reference, status, metadata)
  VALUES
    (p_user_id, 'credit', p_amount, 'Paystack Wallet Funding', p_reference, 'successful', COALESCE(p_metadata, '{}'::jsonb));

  RETURN jsonb_build_object('success', true, 'duplicate', false);
END;
$function$;


-- A one-off production-only recovery for a previously verified Paystack deposit
-- was executed when this migration originally ran. It is intentionally excluded
-- from replayable migration SQL so a fresh database cannot credit the same customer again.
