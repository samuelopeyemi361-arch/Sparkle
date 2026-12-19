
CREATE OR REPLACE FUNCTION public.sparkle_credit_paystack_deposit(
  p_user_id uuid,
  p_amount numeric,
  p_reference text,
  p_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  v_result := public.process_paystack_wallet_funding(
    p_user_id,
    p_reference,
    p_amount,
    coalesce(p_metadata, '{}'::jsonb)
  );

  IF coalesce((v_result->>'conflict')::boolean, false) THEN
    RETURN jsonb_build_object(
      'success', false,
      'duplicate', true,
      'message', 'Payment reference conflict; wallet was not credited.'
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'duplicate', coalesce((v_result->>'duplicate')::boolean, false),
    'status', v_result->>'status',
    'gross_amount', v_result->'gross_amount',
    'fee_percent', v_result->'fee_percent',
    'fee_amount', v_result->'fee_amount',
    'credited_amount', v_result->'net_amount',
    'transaction_id', v_result->'transaction_id'
  );
EXCEPTION WHEN OTHERS THEN
  RETURN jsonb_build_object('success', false, 'message', SQLERRM);
END;
$function$;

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
SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_metadata jsonb;
  v_result jsonb;
BEGIN
  v_metadata := coalesce(p_metadata, '{}'::jsonb) ||
    jsonb_build_object(
      'source', 'paystack_webhook',
      'currency', 'NGN',
      'verified_paid_at', p_paid_at,
      'receipt_ready', true
    );

  v_result := public.process_paystack_wallet_funding(
    p_user_id,
    p_reference,
    p_gross_amount,
    v_metadata
  );

  IF coalesce((v_result->>'conflict')::boolean, false) THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Reference already exists with conflicting details. No additional credit was made.'
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'duplicate', coalesce((v_result->>'duplicate')::boolean, false),
    'status', v_result->>'status',
    'gross_amount', v_result->'gross_amount',
    'fee_percent', v_result->'fee_percent',
    'fee_amount', v_result->'fee_amount',
    'credited_amount', v_result->'net_amount',
    'transaction_id', v_result->'transaction_id'
  );
EXCEPTION WHEN OTHERS THEN
  RETURN jsonb_build_object('success', false, 'error', SQLERRM);
END;
$function$;
