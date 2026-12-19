CREATE OR REPLACE FUNCTION public.sparkle_finish_fleexa_smsotp(
  p_user_id uuid,
  p_request_id text,
  p_status text,
  p_provider_response jsonb,
  p_error text DEFAULT NULL,
  p_provider_request_id text DEFAULT NULL,
  p_phone_number text DEFAULT NULL,
  p_sms_code text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  o public.sparkle_fleexa_smsotp_orders%rowtype;
  v_tx public.wallet_transactions%rowtype;
  v_refund public.wallet_transactions%rowtype;
  v_refund_reference text;
  v_refund_id uuid;
  v_provider_status text;
  v_clean_code text;
BEGIN
  IF p_user_id IS NULL OR coalesce(trim(p_request_id), '') = ''
     OR p_status NOT IN ('success','failed','unknown','cancelled') THEN
    RETURN jsonb_build_object('success',false,'message','Invalid SMS OTP finalization details.');
  END IF;

  SELECT * INTO o
  FROM public.sparkle_fleexa_smsotp_orders
  WHERE user_id=p_user_id AND request_id=p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success',false,'message','SMS OTP order not found.');
  END IF;

  IF o.status='success' THEN
    RETURN jsonb_build_object('success',true,'status','success','duplicate',true,'refunded',false);
  END IF;

  IF o.status IN ('failed','cancelled') THEN
    RETURN jsonb_build_object('success',true,'status',o.status,'duplicate',true,'refunded',true);
  END IF;

  v_provider_status := lower(coalesce(
    p_provider_response #>> '{data,status}',
    p_provider_response #>> '{data,code}',
    p_provider_response #>> '{status}',
    p_provider_response #>> '{code}',
    ''
  ));
  v_clean_code := nullif(trim(p_sms_code), '');

  -- Never mark an activation as delivered without an actual SMS code.
  IF p_status='success' AND (
    v_clean_code IS NULL
    OR lower(v_clean_code) IN ('received','completed','complete','success','successful','pending','active','canceled','cancelled','expired','finished')
    OR v_provider_status NOT IN ('received','completed','complete','success','successful','finished')
  ) THEN
    UPDATE public.sparkle_fleexa_smsotp_orders
    SET status='unknown',
        provider_response=p_provider_response,
        provider_request_id=coalesce(p_provider_request_id,provider_request_id),
        phone_number=coalesce(p_phone_number,phone_number),
        error_message='Provider activation exists; awaiting a confirmed SMS code.',
        updated_at=now()
    WHERE id=o.id;
    RETURN jsonb_build_object('success',true,'status','unknown','refunded',false,'awaiting_sms_code',true);
  END IF;

  SELECT * INTO v_tx
  FROM public.wallet_transactions
  WHERE user_id=p_user_id AND reference=p_request_id AND type='debit'
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success',false,'message','Reserved SMS OTP wallet transaction not found; order needs review.');
  END IF;

  IF p_status='success' THEN
    UPDATE public.wallet_transactions
    SET status='successful',
        metadata=coalesce(metadata,'{}'::jsonb) ||
          jsonb_build_object(
            'sms_code',v_clean_code,
            'phone_number',coalesce(p_phone_number,o.phone_number),
            'provider_request_id',coalesce(p_provider_request_id,o.provider_request_id),
            'stage','completed',
            'provider_response',coalesce(p_provider_response,'{}'::jsonb)
          )
    WHERE id=v_tx.id;

    UPDATE public.sparkle_fleexa_smsotp_orders
    SET status='success',
        provider_response=p_provider_response,
        provider_request_id=coalesce(p_provider_request_id,provider_request_id),
        phone_number=coalesce(p_phone_number,phone_number),
        sms_code=v_clean_code,
        error_message=NULL,
        updated_at=now()
    WHERE id=o.id;

    RETURN jsonb_build_object('success',true,'status','success','refunded',false);
  END IF;

  IF p_status IN ('failed','cancelled') THEN
    v_refund_reference := p_request_id || ':refund';

    SELECT * INTO v_refund
    FROM public.wallet_transactions
    WHERE reference=v_refund_reference
    FOR UPDATE;

    IF FOUND THEN
      IF v_refund.user_id<>p_user_id OR v_refund.type<>'credit'
         OR v_refund.amount<>o.selling_price_ngn
         OR v_refund.service<>'SMS OTP refund - ' || o.service_name
         OR v_refund.status<>'successful' THEN
        RETURN jsonb_build_object('success',false,'message','Refund reference conflict; order needs review.');
      END IF;
    ELSE
      INSERT INTO public.wallet_transactions
        (user_id,type,amount,service,reference,status,metadata)
      VALUES
        (p_user_id,'credit',o.selling_price_ngn,
         'SMS OTP refund - ' || o.service_name,
         v_refund_reference,'successful',
         jsonb_build_object(
           'reason',coalesce(p_error,'Provider confirmed ' || p_status),
           'request_id',p_request_id,
           'order_id',o.id,
           'provider_response',coalesce(p_provider_response,'{}'::jsonb)
         ))
      ON CONFLICT (reference) DO NOTHING
      RETURNING id INTO v_refund_id;

      IF v_refund_id IS NOT NULL THEN
        UPDATE public.wallets
        SET balance=balance+o.selling_price_ngn,updated_at=now()
        WHERE user_id=p_user_id;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Wallet missing while applying SMS OTP refund';
        END IF;
      ELSE
        SELECT * INTO v_refund
        FROM public.wallet_transactions
        WHERE reference=v_refund_reference
        FOR UPDATE;
        IF NOT FOUND OR v_refund.user_id<>p_user_id OR v_refund.type<>'credit'
           OR v_refund.amount<>o.selling_price_ngn
           OR v_refund.service<>'SMS OTP refund - ' || o.service_name
           OR v_refund.status<>'successful' THEN
          RETURN jsonb_build_object('success',false,'message','Refund reference conflict; order needs review.');
        END IF;
      END IF;
    END IF;

    UPDATE public.wallet_transactions
    SET status='refunded',
        metadata=coalesce(metadata,'{}'::jsonb) ||
          jsonb_build_object('stage','refunded','provider_response',coalesce(p_provider_response,'{}'::jsonb))
    WHERE id=v_tx.id;

    UPDATE public.sparkle_fleexa_smsotp_orders
    SET status=p_status,
        provider_response=p_provider_response,
        provider_request_id=coalesce(p_provider_request_id,provider_request_id),
        phone_number=coalesce(p_phone_number,phone_number),
        sms_code=NULL,
        error_message=p_error,
        updated_at=now()
    WHERE id=o.id;

    RETURN jsonb_build_object('success',true,'status',p_status,'refunded',true);
  END IF;

  UPDATE public.sparkle_fleexa_smsotp_orders
  SET status='unknown',
      provider_response=p_provider_response,
      provider_request_id=coalesce(p_provider_request_id,provider_request_id),
      phone_number=coalesce(p_phone_number,phone_number),
      error_message=p_error,
      updated_at=now()
  WHERE id=o.id;

  RETURN jsonb_build_object('success',true,'status','unknown','refunded',false);
END;
$function$;
