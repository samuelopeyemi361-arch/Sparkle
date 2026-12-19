
CREATE TABLE IF NOT EXISTS public.sparkle_fleexa_smsotp_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  request_id text NOT NULL,
  service_name text NOT NULL,
  country text NOT NULL DEFAULT 'US',
  provider_price_usd numeric(14,4) NOT NULL CHECK (provider_price_usd > 0),
  provider_cost_ngn numeric(14,2) NOT NULL CHECK (provider_cost_ngn > 0),
  selling_price_ngn numeric(14,2) NOT NULL CHECK (selling_price_ngn > 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','success','failed','cancelled','unknown')),
  provider_request_id text,
  phone text,
  sms_code text,
  provider_response jsonb,
  error_message text,
  wallet_transaction_id uuid REFERENCES public.wallet_transactions(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, request_id)
);

ALTER TABLE public.sparkle_fleexa_smsotp_orders ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.sparkle_fleexa_smsotp_orders FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.sparkle_fleexa_smsotp_orders TO service_role;

CREATE OR REPLACE FUNCTION public.sparkle_reserve_fleexa_smsotp(
  p_user_id uuid,
  p_request_id text,
  p_service_name text,
  p_provider_price_usd numeric,
  p_provider_cost_ngn numeric,
  p_selling_price_ngn numeric
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_wallet public.wallets%rowtype;
  v_existing public.sparkle_fleexa_smsotp_orders%rowtype;
  v_order_id uuid;
  v_tx_id uuid;
  v_reference text;
  v_cost numeric(14,2);
  v_price numeric(14,2);
BEGIN
  IF p_user_id IS NULL
     OR coalesce(trim(p_request_id), '') = ''
     OR length(p_request_id) > 120
     OR coalesce(trim(p_service_name), '') = ''
     OR p_provider_price_usd IS NULL OR p_provider_price_usd <= 0
     OR p_provider_cost_ngn IS NULL OR p_provider_cost_ngn <= 0
     OR p_selling_price_ngn IS NULL OR p_selling_price_ngn < p_provider_cost_ngn
     OR p_selling_price_ngn > 1000000 THEN
    RETURN jsonb_build_object('success', false, 'message', 'Invalid SMS OTP order details.');
  END IF;

  SELECT * INTO v_wallet FROM public.wallets WHERE user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'message', 'Sparkle wallet was not found.');
  END IF;

  SELECT * INTO v_existing
  FROM public.sparkle_fleexa_smsotp_orders
  WHERE user_id = p_user_id AND request_id = p_request_id
  FOR UPDATE;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'success', false, 'duplicate', true, 'status', v_existing.status,
      'message', 'This SMS OTP request already exists. Check its status before retrying.'
    );
  END IF;

  v_price := round(p_selling_price_ngn, 2);
  IF coalesce(v_wallet.balance, 0) < v_price THEN
    RETURN jsonb_build_object('success', false, 'code', 'INSUFFICIENT_FUNDS', 'status', 'insufficient_funds',
      'message', 'Insufficient Sparkle wallet balance.');
  END IF;

  v_reference := 'FLEX-OTP-' || replace(p_user_id::text, '-', '') || '-' || p_request_id;

  INSERT INTO public.sparkle_fleexa_smsotp_orders
    (user_id, request_id, service_name, provider_price_usd, provider_cost_ngn, selling_price_ngn, status)
  VALUES
    (p_user_id, p_request_id, trim(p_service_name), round(p_provider_price_usd, 4), round(p_provider_cost_ngn, 2), v_price, 'pending')
  RETURNING id INTO v_order_id;

  UPDATE public.wallets SET balance = balance - v_price, updated_at = now()
  WHERE user_id = p_user_id;

  INSERT INTO public.wallet_transactions
    (user_id, type, amount, service, reference, status, metadata)
  VALUES
    (p_user_id, 'debit', v_price, 'SMS OTP', v_reference, 'pending',
      jsonb_build_object('provider','Fleexa','request_id',p_request_id,'service_name',trim(p_service_name),
        'provider_cost_ngn',round(p_provider_cost_ngn,2),'provider_price_usd',round(p_provider_price_usd,4),
        'selling_price_ngn',v_price,'stage','reserved'))
  RETURNING id INTO v_tx_id;

  UPDATE public.sparkle_fleexa_smsotp_orders
    SET wallet_transaction_id = v_tx_id, updated_at = now()
    WHERE id = v_order_id;

  RETURN jsonb_build_object('success', true, 'status', 'pending', 'reserved_amount', v_price, 'request_id', p_request_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.sparkle_finish_fleexa_smsotp(
  p_user_id uuid,
  p_request_id text,
  p_status text,
  p_provider_response jsonb DEFAULT NULL,
  p_error text DEFAULT NULL,
  p_provider_request_id text DEFAULT NULL,
  p_phone_number text DEFAULT NULL,
  p_sms_code text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_order public.sparkle_fleexa_smsotp_orders%rowtype;
  v_tx public.wallet_transactions%rowtype;
  v_final_status text;
  v_refunded boolean := false;
BEGIN
  IF p_user_id IS NULL OR coalesce(trim(p_request_id),'') = '' THEN
    RETURN jsonb_build_object('success', false, 'message', 'Missing order reference.');
  END IF;
  IF p_status NOT IN ('success','failed','cancelled','unknown','pending') THEN
    RETURN jsonb_build_object('success', false, 'message', 'Invalid order status.');
  END IF;

  SELECT * INTO v_order FROM public.sparkle_fleexa_smsotp_orders
    WHERE user_id = p_user_id AND request_id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'message', 'SMS OTP order not found.');
  END IF;

  IF v_order.status IN ('success','failed','cancelled') THEN
    RETURN jsonb_build_object('success', true, 'duplicate', true, 'status', v_order.status,
      'refunded', v_order.status IN ('failed','cancelled'));
  END IF;

  SELECT * INTO v_tx FROM public.wallet_transactions
    WHERE id = v_order.wallet_transaction_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Wallet transaction is missing for SMS OTP order';
  END IF;

  v_final_status := p_status;
  -- An accepted activation without a real SMS code is still pending, not completed.
  IF p_status = 'success' AND coalesce(trim(p_sms_code), '') = '' THEN
    v_final_status := 'pending';
  END IF;

  IF v_final_status IN ('failed','cancelled') THEN
    IF v_tx.status = 'pending' THEN
      UPDATE public.wallets SET balance = balance + v_tx.amount, updated_at = now()
        WHERE user_id = p_user_id;
      IF NOT FOUND THEN RAISE EXCEPTION 'Wallet missing during SMS OTP refund'; END IF;
      UPDATE public.wallet_transactions
        SET status = 'refunded',
            metadata = coalesce(metadata,'{}'::jsonb) || jsonb_build_object(
              'stage','refunded','refund_reason',coalesce(p_error,v_final_status),
              'provider_response',p_provider_response)
        WHERE id = v_tx.id;
      v_refunded := true;
    ELSIF v_tx.status <> 'refunded' THEN
      RAISE EXCEPTION 'SMS OTP order is not refundable from current wallet transaction status';
    END IF;
  ELSIF v_final_status = 'success' THEN
    UPDATE public.wallet_transactions
      SET status = 'successful',
          metadata = coalesce(metadata,'{}'::jsonb) || jsonb_build_object(
            'stage','completed','provider_response',p_provider_response,
            'provider_request_id',p_provider_request_id,'phone',p_phone_number)
      WHERE id = v_tx.id AND status = 'pending';
    IF NOT FOUND AND v_tx.status <> 'successful' THEN
      RAISE EXCEPTION 'Could not finalize SMS OTP wallet transaction';
    END IF;
  ELSE
    UPDATE public.wallet_transactions
      SET status = 'pending',
          metadata = coalesce(metadata,'{}'::jsonb) || jsonb_build_object(
            'stage','provider_pending','provider_response',p_provider_response,
            'provider_request_id',p_provider_request_id,'last_error',p_error)
      WHERE id = v_tx.id AND status = 'pending';
  END IF;

  UPDATE public.sparkle_fleexa_smsotp_orders
    SET status = v_final_status,
        provider_request_id = coalesce(p_provider_request_id, provider_request_id),
        phone = coalesce(p_phone_number, phone),
        sms_code = CASE WHEN v_final_status = 'success' THEN coalesce(p_sms_code,sms_code) ELSE sms_code END,
        provider_response = coalesce(p_provider_response, provider_response),
        error_message = coalesce(p_error, error_message),
        updated_at = now()
    WHERE id = v_order.id;

  RETURN jsonb_build_object('success', true, 'status', v_final_status, 'refunded', v_refunded,
    'request_id', p_request_id);
END;
$function$;

REVOKE ALL ON FUNCTION public.sparkle_reserve_fleexa_smsotp(uuid,text,text,numeric,numeric,numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sparkle_reserve_fleexa_smsotp(uuid,text,text,numeric,numeric,numeric) TO service_role;
REVOKE ALL ON FUNCTION public.sparkle_finish_fleexa_smsotp(uuid,text,text,jsonb,text,text,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sparkle_finish_fleexa_smsotp(uuid,text,text,jsonb,text,text,text,text) TO service_role;

CREATE OR REPLACE FUNCTION public.process_paystack_wallet_funding(
  p_user_id uuid, p_reference text, p_gross_amount numeric, p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
DECLARE
  v_fee numeric(12,2);
  v_net numeric(12,2);
  v_transaction_id uuid;
BEGIN
  IF p_user_id IS NULL OR COALESCE(trim(p_reference), '') = '' OR p_gross_amount IS NULL OR p_gross_amount <= 0 THEN
    RAISE EXCEPTION 'Invalid Paystack funding parameters';
  END IF;
  SELECT id INTO v_transaction_id FROM public.wallet_transactions WHERE reference = p_reference;
  IF FOUND THEN RETURN jsonb_build_object('processed', false, 'duplicate', true); END IF;

  -- Exactly ₦20,000 and above uses 2%; below ₦20,000 uses 3%.
  v_fee := round(p_gross_amount * CASE WHEN p_gross_amount < 20000 THEN 0.03 ELSE 0.02 END, 2);
  v_net := round(p_gross_amount - v_fee, 2);

  INSERT INTO public.wallet_transactions
    (user_id, type, amount, service, reference, status, metadata)
  VALUES
    (p_user_id, 'credit', v_net, 'Paystack Wallet Funding', p_reference, 'successful',
      COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object(
        'gross_amount', p_gross_amount, 'bank_fee', v_fee, 'net_amount', v_net))
  ON CONFLICT (reference) DO NOTHING RETURNING id INTO v_transaction_id;
  IF v_transaction_id IS NULL THEN RETURN jsonb_build_object('processed', false, 'duplicate', true); END IF;

  UPDATE public.wallets SET balance = balance + v_net, updated_at = now() WHERE user_id = p_user_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Wallet not found for Paystack funding'; END IF;

  RETURN jsonb_build_object('processed', true, 'duplicate', false, 'gross_amount', p_gross_amount, 'fee', v_fee, 'net_amount', v_net);
END;
$function$;
