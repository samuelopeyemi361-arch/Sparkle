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
  v_fee numeric(12,2);
  v_net numeric(12,2);
  v_transaction_id uuid;
BEGIN
  IF p_user_id IS NULL OR COALESCE(trim(p_reference), '') = '' OR p_gross_amount IS NULL OR p_gross_amount <= 0 THEN
    RAISE EXCEPTION 'Invalid Paystack funding parameters';
  END IF;

  -- Lock the wallet row so concurrent events cannot overwrite each other's balance updates.
  PERFORM 1 FROM public.wallets WHERE user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Wallet not found for Paystack funding';
  END IF;

  -- A reference is the idempotency key: never credit the same Paystack transfer twice.
  IF EXISTS (SELECT 1 FROM public.wallet_transactions WHERE reference = p_reference) THEN
    RETURN jsonb_build_object('processed', false, 'duplicate', true);
  END IF;

  v_fee := round(p_gross_amount * CASE WHEN p_gross_amount < 20000 THEN 0.03 ELSE 0.02 END, 2);
  v_net := round(p_gross_amount - v_fee, 2);

  INSERT INTO public.wallet_transactions
    (user_id, type, amount, service, reference, status, metadata)
  VALUES
    (p_user_id, 'credit', v_net, 'Paystack Wallet Funding', p_reference, 'successful',
     COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object(
       'gross_amount', p_gross_amount,
       'bank_fee', v_fee,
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
    'fee', v_fee,
    'net_amount', v_net
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.process_paystack_wallet_funding(uuid,text,numeric,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_paystack_wallet_funding(uuid,text,numeric,jsonb) TO service_role;
