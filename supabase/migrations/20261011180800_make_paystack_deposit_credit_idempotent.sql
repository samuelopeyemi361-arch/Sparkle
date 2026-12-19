CREATE OR REPLACE FUNCTION public.sparkle_credit_paystack_deposit(
 p_user_id uuid, p_amount numeric, p_reference text, p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_existing public.wallet_transactions%rowtype; v_id uuid;
BEGIN
 IF p_user_id IS NULL OR p_amount IS NULL OR p_amount<=0 OR p_amount<>round(p_amount,2)
 OR coalesce(trim(p_reference),'')='' OR length(trim(p_reference))>120 THEN
  RETURN jsonb_build_object('success',false,'message','Invalid deposit details.');
 END IF;
 PERFORM 1 FROM public.wallets WHERE user_id=p_user_id FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'message','Wallet not found.'); END IF;
 SELECT * INTO v_existing FROM public.wallet_transactions WHERE reference=trim(p_reference) FOR UPDATE;
 IF FOUND THEN
  IF v_existing.user_id=p_user_id AND v_existing.type='credit' AND v_existing.amount=p_amount
    AND v_existing.service='Paystack Wallet Funding' AND v_existing.status='successful'
  THEN RETURN jsonb_build_object('success',true,'duplicate',true);
  END IF;
  RETURN jsonb_build_object('success',false,'message','Payment reference conflict; wallet was not credited.');
 END IF;
 INSERT INTO public.wallet_transactions(user_id,type,amount,service,reference,status,metadata)
 VALUES(p_user_id,'credit',p_amount,'Paystack Wallet Funding',trim(p_reference),'successful',coalesce(p_metadata,'{}'::jsonb))
 ON CONFLICT(reference) DO NOTHING RETURNING id INTO v_id;
 IF v_id IS NULL THEN
  SELECT * INTO v_existing FROM public.wallet_transactions WHERE reference=trim(p_reference) FOR UPDATE;
  IF FOUND AND v_existing.user_id=p_user_id AND v_existing.type='credit' AND v_existing.amount=p_amount
    AND v_existing.service='Paystack Wallet Funding' AND v_existing.status='successful'
  THEN RETURN jsonb_build_object('success',true,'duplicate',true); END IF;
  RETURN jsonb_build_object('success',false,'message','Payment reference conflict; wallet was not credited.');
 END IF;
 UPDATE public.wallets SET balance=balance+p_amount,updated_at=now() WHERE user_id=p_user_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'Wallet not found'; END IF;
 RETURN jsonb_build_object('success',true,'duplicate',false);
END; $$;
REVOKE ALL ON FUNCTION public.sparkle_credit_paystack_deposit(uuid,numeric,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.sparkle_credit_paystack_deposit(uuid,numeric,text,jsonb) TO service_role;
