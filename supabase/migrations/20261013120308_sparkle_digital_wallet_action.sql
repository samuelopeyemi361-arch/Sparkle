-- Additive wallet reservation/settlement helper for Sparkle Bulk SMS and Social Media Market.
-- Does not alter or replace existing wallet functions or tables.

CREATE OR REPLACE FUNCTION public.sparkle_digital_wallet_action(
  p_user_id uuid,
  p_action text,
  p_reference text,
  p_amount numeric,
  p_service text,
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
  v_action text := lower(coalesce(p_action, ''));
  v_amount numeric(14,2) := round(coalesce(p_amount, 0), 2);
  v_reserved numeric(14,2);
  v_difference numeric(14,2);
BEGIN
  IF p_user_id IS NULL OR p_reference IS NULL OR length(trim(p_reference)) < 12 OR length(trim(p_reference)) > 100 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid purchase reference.');
  END IF;
  IF p_service IS NULL OR length(trim(p_service)) = 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid service name.');
  END IF;

  IF v_action = 'reserve' THEN
    IF v_amount < 0.01 OR v_amount > 1000000 THEN
      RETURN jsonb_build_object('success', false, 'error', 'Invalid digital-service amount.');
    END IF;

    SELECT * INTO v_wallet FROM public.wallets WHERE user_id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'error', 'Sparkle wallet was not found.');
    END IF;

    SELECT * INTO v_tx FROM public.wallet_transactions WHERE reference = p_reference FOR UPDATE;
    IF FOUND THEN
      IF v_tx.user_id = p_user_id AND v_tx.service = p_service THEN
        RETURN jsonb_build_object('success', true, 'duplicate', true, 'status', v_tx.status, 'amount', v_tx.amount);
      END IF;
      RETURN jsonb_build_object('success', false, 'error', 'Reference already used.');
    END IF;

    IF coalesce(v_wallet.balance, 0) < v_amount THEN
      RETURN jsonb_build_object('success', false, 'error', 'Insufficient Sparkle wallet balance.');
    END IF;

    UPDATE public.wallets
      SET balance = balance - v_amount, updated_at = now()
      WHERE user_id = p_user_id;

    INSERT INTO public.wallet_transactions
      (user_id, type, amount, service, reference, status, metadata)
    VALUES
      (p_user_id, 'debit', v_amount, p_service, p_reference, 'pending',
       coalesce(p_metadata, '{}'::jsonb) || jsonb_build_object('stage', 'reserved', 'reserved_amount', v_amount));

    RETURN jsonb_build_object('success', true, 'status', 'pending', 'reservedAmount', v_amount);

  ELSIF v_action IN ('success', 'failure', 'pending') THEN
    SELECT * INTO v_tx FROM public.wallet_transactions WHERE reference = p_reference FOR UPDATE;
    IF NOT FOUND OR v_tx.user_id <> p_user_id OR v_tx.service <> p_service THEN
      RETURN jsonb_build_object('success', false, 'error', 'Purchase reference was not found.');
    END IF;

    IF v_tx.status IN ('successful', 'refunded', 'failed') THEN
      RETURN jsonb_build_object('success', true, 'duplicate', true, 'status', v_tx.status, 'amount', v_tx.amount);
    END IF;

    v_reserved := round(v_tx.amount, 2);

    IF v_action = 'success' THEN
      IF v_amount < 0 OR v_amount > v_reserved THEN
        RETURN jsonb_build_object('success', false, 'error', 'Final charge exceeds the approved reservation. Reconciliation is required.');
      END IF;

      v_difference := v_reserved - v_amount;
      IF v_difference > 0 THEN
        UPDATE public.wallets
          SET balance = balance + v_difference, updated_at = now()
          WHERE user_id = p_user_id;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Wallet not found while returning unused reservation';
        END IF;
      END IF;

      UPDATE public.wallet_transactions
        SET amount = v_amount,
            status = 'successful',
            metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_metadata, '{}'::jsonb)
              || jsonb_build_object('stage', 'completed', 'reserved_amount', v_reserved,
                                    'final_customer_charge', v_amount,
                                    'reservation_returned', v_difference)
        WHERE reference = p_reference AND user_id = p_user_id;

      RETURN jsonb_build_object('success', true, 'status', 'successful', 'amount', v_amount, 'reservationReturned', v_difference);

    ELSIF v_action = 'failure' THEN
      UPDATE public.wallets
        SET balance = balance + v_reserved, updated_at = now()
        WHERE user_id = p_user_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Wallet not found while refunding digital-service order';
      END IF;

      UPDATE public.wallet_transactions
        SET status = 'refunded',
            metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_metadata, '{}'::jsonb)
              || jsonb_build_object('stage', 'refunded', 'reserved_amount', v_reserved,
                                    'reservation_returned', v_reserved)
        WHERE reference = p_reference AND user_id = p_user_id;

      RETURN jsonb_build_object('success', true, 'status', 'refunded', 'amount', v_reserved);

    ELSE
      UPDATE public.wallet_transactions
        SET status = 'pending',
            metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_metadata, '{}'::jsonb)
              || jsonb_build_object('stage', 'provider_pending', 'reserved_amount', v_reserved)
        WHERE reference = p_reference AND user_id = p_user_id;
      RETURN jsonb_build_object('success', true, 'status', 'pending', 'reservedAmount', v_reserved);
    END IF;
  ELSE
    RETURN jsonb_build_object('success', false, 'error', 'Unsupported digital wallet action.');
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.sparkle_digital_wallet_action(uuid, text, text, numeric, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sparkle_digital_wallet_action(uuid, text, text, numeric, text, jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.sparkle_digital_wallet_action(uuid, text, text, numeric, text, jsonb) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.sparkle_digital_wallet_action(uuid, text, text, numeric, text, jsonb) TO service_role;
