CREATE OR REPLACE FUNCTION public.process_paystack_wallet_funding(
  p_user_id uuid,
  p_reference text,
  p_gross_amount numeric,
  p_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_fee numeric(12,2);
  v_net numeric(12,2);
  v_transaction_id uuid;
BEGIN
  IF p_user_id IS NULL OR COALESCE(trim(p_reference), '') = '' OR p_gross_amount IS NULL OR p_gross_amount <= 0 THEN
    RAISE EXCEPTION 'Invalid Paystack funding parameters';
  END IF;

  SELECT id INTO v_transaction_id
  FROM public.wallet_transactions
  WHERE reference = p_reference;

  IF FOUND THEN
    RETURN jsonb_build_object('processed', false, 'duplicate', true);
  END IF;

  v_fee := round(p_gross_amount * CASE WHEN p_gross_amount <= 20000 THEN 0.03 ELSE 0.02 END, 2);
  v_net := round(p_gross_amount - v_fee, 2);

  INSERT INTO public.wallet_transactions
    (user_id, type, amount, service, reference, status, metadata)
  VALUES
    (p_user_id, 'credit', v_net, 'Paystack Wallet Funding', p_reference, 'successful',
      COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object(
        'gross_amount', p_gross_amount,
        'bank_fee', v_fee,
        'net_amount', v_net
      ))
  ON CONFLICT (reference) DO NOTHING
  RETURNING id INTO v_transaction_id;

  IF v_transaction_id IS NULL THEN
    RETURN jsonb_build_object('processed', false, 'duplicate', true);
  END IF;

  UPDATE public.wallets
  SET balance = balance + v_net,
      updated_at = now()
  WHERE user_id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Wallet not found for Paystack funding';
  END IF;

  RETURN jsonb_build_object('processed', true, 'duplicate', false, 'gross_amount', p_gross_amount, 'fee', v_fee, 'net_amount', v_net);
END;
$$;

REVOKE ALL ON FUNCTION public.process_paystack_wallet_funding(uuid, text, numeric, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.process_paystack_wallet_funding(uuid, text, numeric, jsonb) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_paystack_wallet_funding(uuid, text, numeric, jsonb) TO service_role;
