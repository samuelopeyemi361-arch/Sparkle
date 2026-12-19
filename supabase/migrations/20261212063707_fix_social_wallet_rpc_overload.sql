
BEGIN;

DROP FUNCTION public.sparkle_digital_wallet_action(uuid, text, text, numeric, text, text, jsonb);

CREATE FUNCTION public.sparkle_digital_wallet_action(
  p_user_id uuid,
  p_action text,
  p_reference text,
  p_amount numeric,
  p_service text,
  p_phone text,
  p_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_wallet public.wallets%rowtype;
  v_tx public.wallet_transactions%rowtype;
BEGIN
  IF p_user_id IS NULL OR p_reference IS NULL OR length(trim(p_reference)) < 8 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid purchase reference.');
  END IF;

  IF lower(trim(coalesce(p_service, ''))) NOT IN ('gift card', 'game & app top up', 'telegram top up', 'telegram stars', 'telegram premium') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unsupported digital service.');
  END IF;

  IF p_action = 'reserve' THEN
    IF p_amount IS NULL OR p_amount < 1 OR p_amount > 1000000 THEN
      RETURN jsonb_build_object('success', false, 'error', 'Invalid digital purchase amount.');
    END IF;

    -- Lock the wallet before checking the reference so concurrent calls serialize.
    SELECT * INTO v_wallet
      FROM public.wallets
      WHERE user_id = p_user_id
      FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'error', 'Sparkle wallet was not found.');
    END IF;

    SELECT * INTO v_tx
      FROM public.wallet_transactions
      WHERE reference = p_reference
      FOR UPDATE;
    IF FOUND THEN
      IF v_tx.user_id = p_user_id
         AND v_tx.service = p_service
         AND v_tx.amount = p_amount THEN
        RETURN jsonb_build_object('success', true, 'duplicate', true, 'status', v_tx.status);
      END IF;
      RETURN jsonb_build_object('success', false, 'error', 'Reference already used.');
    END IF;

    IF coalesce(v_wallet.balance, 0) < p_amount THEN
      RETURN jsonb_build_object('success', false, 'error', 'Insufficient Sparkle wallet balance.');
    END IF;

    UPDATE public.wallets
      SET balance = balance - p_amount, updated_at = now()
      WHERE user_id = p_user_id;

    INSERT INTO public.wallet_transactions
      (user_id, type, amount, service, reference, status, metadata)
    VALUES
      (p_user_id, 'debit', p_amount, p_service, p_reference, 'pending',
       coalesce(p_metadata, '{}'::jsonb) || jsonb_build_object('phone', p_phone, 'stage', 'reserved'));

    RETURN jsonb_build_object('success', true, 'status', 'pending');
  ELSIF p_action IN ('success', 'failure', 'pending') THEN
    SELECT * INTO v_tx
      FROM public.wallet_transactions
      WHERE reference = p_reference
      FOR UPDATE;
    IF NOT FOUND OR v_tx.user_id <> p_user_id OR v_tx.service <> p_service THEN
      RETURN jsonb_build_object('success', false, 'error', 'Purchase reference was not found.');
    END IF;

    IF v_tx.status IN ('successful', 'refunded', 'failed') THEN
      RETURN jsonb_build_object('success', true, 'duplicate', true, 'status', v_tx.status);
    END IF;

    IF p_action = 'success' THEN
      UPDATE public.wallet_transactions
        SET status = 'successful',
            metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_metadata, '{}'::jsonb) || jsonb_build_object('stage', 'completed')
        WHERE reference = p_reference;
      RETURN jsonb_build_object('success', true, 'status', 'successful');
    ELSIF p_action = 'failure' THEN
      UPDATE public.wallets
        SET balance = balance + v_tx.amount, updated_at = now()
        WHERE user_id = p_user_id;
      UPDATE public.wallet_transactions
        SET status = 'refunded',
            metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_metadata, '{}'::jsonb) || jsonb_build_object('stage', 'refunded')
        WHERE reference = p_reference;
      RETURN jsonb_build_object('success', true, 'status', 'refunded');
    ELSE
      UPDATE public.wallet_transactions
        SET status = 'pending',
            metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_metadata, '{}'::jsonb) || jsonb_build_object('stage', 'provider_pending')
        WHERE reference = p_reference;
      RETURN jsonb_build_object('success', true, 'status', 'pending');
    END IF;
  END IF;

  RETURN jsonb_build_object('success', false, 'error', 'Unsupported wallet action.');
END;
$function$;

REVOKE ALL ON FUNCTION public.sparkle_digital_wallet_action(uuid, text, text, numeric, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sparkle_digital_wallet_action(uuid, text, text, numeric, text, text, jsonb) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
