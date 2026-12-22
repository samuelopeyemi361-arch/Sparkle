-- Harden exact wallet amounts, idempotent deposit and purchase settlement.
-- Deposit fee percentages, catalogue prices and supplier routing are unchanged.

CREATE OR REPLACE FUNCTION public.process_paystack_wallet_funding(p_user_id uuid, p_reference text, p_gross_amount numeric, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_gross numeric(14,2);
  v_fee_percent numeric(5,2);
  v_fee numeric(14,2);
  v_net numeric(14,2);
  v_transaction_id uuid;
  v_existing public.wallet_transactions%rowtype;
  v_metadata jsonb;
BEGIN
  IF p_user_id IS NULL
     OR coalesce(trim(p_reference), '') = ''
     OR length(trim(p_reference)) < 6
     OR length(trim(p_reference)) > 120
     OR p_gross_amount IS NULL THEN
    RAISE EXCEPTION 'Invalid Paystack funding parameters';
  END IF;

  v_gross := round(p_gross_amount, 2);
  IF p_gross_amount <> v_gross OR v_gross < 100 OR v_gross > 10000000 THEN
    RAISE EXCEPTION 'Deposit must be between NGN 100 and NGN 10,000,000 with two decimal places';
  END IF;

  -- Preserve the active Sparkle funding fee rule.
  v_fee_percent := CASE WHEN v_gross <= 20000 THEN 3.00 ELSE 2.00 END;
  v_fee := round(v_gross * v_fee_percent / 100, 2);
  v_net := v_gross - v_fee;

  PERFORM 1 FROM public.wallets WHERE user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Wallet not found for Paystack funding';
  END IF;

  -- A repeated Paystack reference is idempotent only when its saved credit
  -- still matches the exact net and (when present) gross amount.
  SELECT * INTO v_existing
  FROM public.wallet_transactions
  WHERE reference = trim(p_reference)
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.user_id = p_user_id
       AND v_existing.service = 'Paystack Wallet Funding'
       AND lower(v_existing.type) IN ('credit', 'deposit')
       AND lower(v_existing.status) IN ('successful', 'success')
       AND v_existing.amount = v_net
       AND (
         nullif(v_existing.metadata->>'gross_amount', '') IS NULL
         OR (v_existing.metadata->>'gross_amount')::numeric = v_gross
       ) THEN
      RETURN jsonb_build_object(
        'processed', false, 'duplicate', true, 'status', 'already_processed',
        'transaction_id', v_existing.id, 'gross_amount', v_gross, 'net_amount', v_net
      );
    END IF;

    RETURN jsonb_build_object(
      'processed', false, 'duplicate', true, 'conflict', true,
      'status', 'reference_conflict'
    );
  END IF;

  v_metadata := coalesce(p_metadata, '{}'::jsonb) ||
    jsonb_build_object(
      'provider', 'paystack',
      'source', 'paystack_webhook',
      'currency', 'NGN',
      'gross_amount', v_gross,
      'sparkle_bank_fee_percent', v_fee_percent,
      'bank_fee', v_fee,
      'sparkle_bank_fee_amount', v_fee,
      'net_amount', v_net,
      'net_credited_amount', v_net,
      'fee_amount', v_fee,
      'fee_percent', v_fee_percent,
      'receipt_ready', true
    );

  INSERT INTO public.wallet_transactions
    (user_id, type, amount, service, reference, status, metadata)
  VALUES
    (p_user_id, 'credit', v_net, 'Paystack Wallet Funding',
     trim(p_reference), 'successful', v_metadata)
  ON CONFLICT (reference) DO NOTHING
  RETURNING id INTO v_transaction_id;

  IF v_transaction_id IS NULL THEN
    SELECT * INTO v_existing
    FROM public.wallet_transactions
    WHERE reference = trim(p_reference)
    FOR UPDATE;

    IF FOUND
       AND v_existing.user_id = p_user_id
       AND v_existing.service = 'Paystack Wallet Funding'
       AND lower(v_existing.type) IN ('credit', 'deposit')
       AND lower(v_existing.status) IN ('successful', 'success')
       AND v_existing.amount = v_net
       AND (
         nullif(v_existing.metadata->>'gross_amount', '') IS NULL
         OR (v_existing.metadata->>'gross_amount')::numeric = v_gross
       ) THEN
      RETURN jsonb_build_object(
        'processed', false, 'duplicate', true, 'status', 'already_processed',
        'transaction_id', v_existing.id, 'gross_amount', v_gross, 'net_amount', v_net
      );
    END IF;

    RETURN jsonb_build_object(
      'processed', false, 'duplicate', true, 'conflict', true,
      'status', 'reference_conflict'
    );
  END IF;

  UPDATE public.wallets
  SET balance = coalesce(balance, 0) + v_net,
      updated_at = now()
  WHERE user_id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Wallet update failed; transaction rolled back';
  END IF;

  RETURN jsonb_build_object(
    'processed', true, 'duplicate', false, 'status', 'credited',
    'gross_amount', v_gross, 'fee_percent', v_fee_percent,
    'fee_amount', v_fee, 'net_amount', v_net, 'transaction_id', v_transaction_id
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.sparkle_airtime_wallet_action(p_user_id uuid, p_action text, p_reference text, p_amount numeric, p_service text, p_phone text DEFAULT NULL::text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_wallet public.wallets%rowtype;
  v_tx public.wallet_transactions%rowtype;
  v_action text := lower(trim(coalesce(p_action, '')));
  v_amount numeric;
BEGIN
  IF p_user_id IS NULL OR p_reference IS NULL
     OR length(trim(p_reference)) < 8 OR length(trim(p_reference)) > 120
     OR nullif(trim(p_service), '') IS NULL OR p_amount IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid purchase details.');
  END IF;

  v_amount := round(p_amount, 2);
  IF p_amount <> v_amount THEN
    RETURN jsonb_build_object('success', false, 'error', 'Purchase amount must be exact to two decimal places.');
  END IF;

  IF v_action = 'reserve' THEN
    IF v_amount > 1000000
       OR (lower(trim(p_service)) = 'data' AND v_amount < 1)
       OR (lower(trim(p_service)) <> 'data' AND v_amount < 100) THEN
      RETURN jsonb_build_object(
        'success', false, 'error',
        CASE WHEN lower(trim(p_service)) = 'data'
          THEN 'Invalid data amount.' ELSE 'Invalid purchase amount.' END
      );
    END IF;

    -- Lock first so simultaneous attempts for one wallet serialize before
    -- checking the idempotency reference.
    SELECT * INTO v_wallet
    FROM public.wallets
    WHERE user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'error', 'Sparkle wallet was not found.');
    END IF;

    SELECT * INTO v_tx
    FROM public.wallet_transactions
    WHERE reference = trim(p_reference)
    FOR UPDATE;

    IF FOUND THEN
      IF v_tx.user_id = p_user_id
         AND v_tx.type = 'debit'
         AND v_tx.service = p_service
         AND v_tx.amount = v_amount THEN
        RETURN jsonb_build_object('success', true, 'duplicate', true, 'status', v_tx.status, 'amount', v_tx.amount);
      END IF;
      RETURN jsonb_build_object('success', false, 'error', 'Reference already used with different purchase details.');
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
      (p_user_id, 'debit', v_amount, p_service, trim(p_reference), 'pending',
       coalesce(p_metadata, '{}'::jsonb) ||
       jsonb_build_object('phone', p_phone, 'stage', 'reserved', 'reserved_amount', v_amount));

    RETURN jsonb_build_object('success', true, 'status', 'pending', 'reserved_amount', v_amount);

  ELSIF v_action IN ('success', 'failure', 'pending') THEN
    SELECT * INTO v_tx
    FROM public.wallet_transactions
    WHERE reference = trim(p_reference)
    FOR UPDATE;

    IF NOT FOUND OR v_tx.user_id <> p_user_id
       OR v_tx.type <> 'debit' OR v_tx.service <> p_service THEN
      RETURN jsonb_build_object('success', false, 'error', 'Purchase reference was not found for this service.');
    END IF;

    IF v_tx.amount <> v_amount THEN
      RETURN jsonb_build_object('success', false, 'error', 'Purchase amount does not match the saved wallet reservation.');
    END IF;

    IF v_tx.status IN ('successful', 'refunded', 'failed') THEN
      RETURN jsonb_build_object('success', true, 'duplicate', true, 'status', v_tx.status, 'amount', v_tx.amount);
    END IF;

    IF v_action = 'success' THEN
      UPDATE public.wallet_transactions
      SET status = 'successful',
          metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_metadata, '{}'::jsonb)
            || jsonb_build_object('stage', 'completed')
      WHERE id = v_tx.id AND status = 'pending';
      RETURN jsonb_build_object('success', true, 'status', 'successful', 'amount', v_tx.amount);

    ELSIF v_action = 'failure' THEN
      UPDATE public.wallets
      SET balance = balance + v_tx.amount, updated_at = now()
      WHERE user_id = p_user_id;
      IF NOT FOUND THEN RAISE EXCEPTION 'Wallet not found while refunding purchase'; END IF;

      UPDATE public.wallet_transactions
      SET status = 'refunded',
          metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_metadata, '{}'::jsonb)
            || jsonb_build_object('stage', 'refunded', 'reservation_returned', v_tx.amount)
      WHERE id = v_tx.id AND status = 'pending';

      RETURN jsonb_build_object('success', true, 'status', 'refunded', 'amount', v_tx.amount);

    ELSE
      UPDATE public.wallet_transactions
      SET metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_metadata, '{}'::jsonb)
        || jsonb_build_object('stage', 'provider_pending')
      WHERE id = v_tx.id AND status = 'pending';
      RETURN jsonb_build_object('success', true, 'status', 'pending', 'reserved_amount', v_tx.amount);
    END IF;
  END IF;

  RETURN jsonb_build_object('success', false, 'error', 'Unsupported wallet action.');
END;
$function$;

CREATE OR REPLACE FUNCTION public.sparkle_digital_wallet_action(p_user_id uuid, p_action text, p_reference text, p_amount numeric, p_service text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_wallet public.wallets%rowtype;
  v_tx public.wallet_transactions%rowtype;
  v_action text := lower(coalesce(p_action, ''));
  v_amount numeric;
  v_reserved numeric;
  v_difference numeric;
  v_original_reserved numeric;
BEGIN
  IF p_user_id IS NULL OR p_reference IS NULL
     OR length(trim(p_reference)) < 12 OR length(trim(p_reference)) > 100
     OR nullif(trim(p_service), '') IS NULL OR p_amount IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid purchase details.');
  END IF;
  v_amount := round(p_amount, 2);
  IF p_amount <> v_amount THEN
    RETURN jsonb_build_object('success', false, 'error', 'Purchase amount must be exact to two decimal places.');
  END IF;

  IF v_action = 'reserve' THEN
    IF v_amount < 0.01 OR v_amount > 1000000 THEN
      RETURN jsonb_build_object('success', false, 'error', 'Invalid digital-service amount.');
    END IF;

    SELECT * INTO v_wallet FROM public.wallets WHERE user_id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'error', 'Sparkle wallet was not found.');
    END IF;

    SELECT * INTO v_tx FROM public.wallet_transactions WHERE reference = trim(p_reference) FOR UPDATE;
    IF FOUND THEN
      v_original_reserved := coalesce(nullif(v_tx.metadata->>'reserved_amount', '')::numeric, v_tx.amount);
      IF v_tx.user_id = p_user_id AND v_tx.type = 'debit'
         AND v_tx.service = p_service AND round(v_original_reserved, 2) = v_amount THEN
        RETURN jsonb_build_object('success', true, 'duplicate', true, 'status', v_tx.status, 'amount', v_tx.amount);
      END IF;
      RETURN jsonb_build_object('success', false, 'error', 'Reference already used with different purchase details.');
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
      (p_user_id, 'debit', v_amount, p_service, trim(p_reference), 'pending',
       coalesce(p_metadata, '{}'::jsonb) ||
       jsonb_build_object('stage', 'reserved', 'reserved_amount', v_amount));

    RETURN jsonb_build_object('success', true, 'status', 'pending', 'reservedAmount', v_amount);

  ELSIF v_action IN ('success', 'failure', 'pending') THEN
    SELECT * INTO v_tx FROM public.wallet_transactions WHERE reference = trim(p_reference) FOR UPDATE;
    IF NOT FOUND OR v_tx.user_id <> p_user_id OR v_tx.type <> 'debit' OR v_tx.service <> p_service THEN
      RETURN jsonb_build_object('success', false, 'error', 'Purchase reference was not found for this service.');
    END IF;

    IF v_tx.status IN ('successful', 'refunded', 'failed') THEN
      RETURN jsonb_build_object('success', true, 'duplicate', true, 'status', v_tx.status, 'amount', v_tx.amount);
    END IF;

    v_reserved := round(v_tx.amount, 2);

    IF v_action = 'success' THEN
      IF v_amount <= 0 OR v_amount > v_reserved THEN
        RETURN jsonb_build_object('success', false, 'error', 'Final charge must be positive and cannot exceed the approved reservation. Reconciliation is required.');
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
                                  'final_customer_charge', v_amount, 'reservation_returned', v_difference)
      WHERE id = v_tx.id AND status = 'pending';

      RETURN jsonb_build_object('success', true, 'status', 'successful',
        'amount', v_amount, 'reservationReturned', v_difference);

    ELSIF v_action = 'failure' THEN
      IF v_amount <> v_reserved THEN
        RETURN jsonb_build_object('success', false, 'error', 'Refund amount does not match the saved reservation.');
      END IF;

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
      WHERE id = v_tx.id AND status = 'pending';

      RETURN jsonb_build_object('success', true, 'status', 'refunded', 'amount', v_reserved);

    ELSE
      IF v_amount <> v_reserved THEN
        RETURN jsonb_build_object('success', false, 'error', 'Pending amount does not match the saved reservation.');
      END IF;
      UPDATE public.wallet_transactions
      SET metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_metadata, '{}'::jsonb)
        || jsonb_build_object('stage', 'provider_pending', 'reserved_amount', v_reserved)
      WHERE id = v_tx.id AND status = 'pending';
      RETURN jsonb_build_object('success', true, 'status', 'pending', 'reservedAmount', v_reserved);
    END IF;
  END IF;

  RETURN jsonb_build_object('success', false, 'error', 'Unsupported wallet action.');
END;
$function$;

CREATE OR REPLACE FUNCTION public.sparkle_digital_wallet_action(p_user_id uuid, p_action text, p_reference text, p_amount numeric, p_service text, p_phone text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_wallet public.wallets%rowtype;
  v_tx public.wallet_transactions%rowtype;
  v_action text := lower(trim(coalesce(p_action, '')));
  v_amount numeric;
BEGIN
  IF p_user_id IS NULL OR p_reference IS NULL
     OR length(trim(p_reference)) < 8 OR length(trim(p_reference)) > 100
     OR p_amount IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid purchase details.');
  END IF;
  v_amount := round(p_amount, 2);
  IF p_amount <> v_amount THEN
    RETURN jsonb_build_object('success', false, 'error', 'Purchase amount must be exact to two decimal places.');
  END IF;

  IF lower(trim(coalesce(p_service, ''))) NOT IN
     ('gift card', 'game & app top up', 'telegram top up', 'telegram stars', 'telegram premium') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unsupported digital service.');
  END IF;

  IF v_action = 'reserve' THEN
    IF v_amount < 1 OR v_amount > 1000000 THEN
      RETURN jsonb_build_object('success', false, 'error', 'Invalid digital purchase amount.');
    END IF;

    SELECT * INTO v_wallet
    FROM public.wallets
    WHERE user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'error', 'Sparkle wallet was not found.');
    END IF;

    SELECT * INTO v_tx
    FROM public.wallet_transactions
    WHERE reference = trim(p_reference)
    FOR UPDATE;

    IF FOUND THEN
      IF v_tx.user_id = p_user_id AND v_tx.type = 'debit'
         AND v_tx.service = p_service AND v_tx.amount = v_amount THEN
        RETURN jsonb_build_object('success', true, 'duplicate', true, 'status', v_tx.status, 'amount', v_tx.amount);
      END IF;
      RETURN jsonb_build_object('success', false, 'error', 'Reference already used with different purchase details.');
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
      (p_user_id, 'debit', v_amount, p_service, trim(p_reference), 'pending',
       coalesce(p_metadata, '{}'::jsonb) ||
       jsonb_build_object('phone', p_phone, 'stage', 'reserved', 'reserved_amount', v_amount));

    RETURN jsonb_build_object('success', true, 'status', 'pending', 'reserved_amount', v_amount);

  ELSIF v_action IN ('success', 'failure', 'pending') THEN
    SELECT * INTO v_tx
    FROM public.wallet_transactions
    WHERE reference = trim(p_reference)
    FOR UPDATE;

    IF NOT FOUND OR v_tx.user_id <> p_user_id
       OR v_tx.type <> 'debit' OR v_tx.service <> p_service THEN
      RETURN jsonb_build_object('success', false, 'error', 'Purchase reference was not found for this service.');
    END IF;

    IF v_tx.amount <> v_amount THEN
      RETURN jsonb_build_object('success', false, 'error', 'Purchase amount does not match the saved wallet reservation.');
    END IF;

    IF v_tx.status IN ('successful', 'refunded', 'failed') THEN
      RETURN jsonb_build_object('success', true, 'duplicate', true, 'status', v_tx.status, 'amount', v_tx.amount);
    END IF;

    IF v_action = 'success' THEN
      UPDATE public.wallet_transactions
      SET status = 'successful',
          metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_metadata, '{}'::jsonb)
            || jsonb_build_object('stage', 'completed')
      WHERE id = v_tx.id AND status = 'pending';
      RETURN jsonb_build_object('success', true, 'status', 'successful', 'amount', v_tx.amount);

    ELSIF v_action = 'failure' THEN
      UPDATE public.wallets
      SET balance = balance + v_tx.amount, updated_at = now()
      WHERE user_id = p_user_id;
      IF NOT FOUND THEN RAISE EXCEPTION 'Wallet not found while refunding digital purchase'; END IF;

      UPDATE public.wallet_transactions
      SET status = 'refunded',
          metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_metadata, '{}'::jsonb)
            || jsonb_build_object('stage', 'refunded', 'reservation_returned', v_tx.amount)
      WHERE id = v_tx.id AND status = 'pending';

      RETURN jsonb_build_object('success', true, 'status', 'refunded', 'amount', v_tx.amount);

    ELSE
      UPDATE public.wallet_transactions
      SET metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_metadata, '{}'::jsonb)
        || jsonb_build_object('stage', 'provider_pending')
      WHERE id = v_tx.id AND status = 'pending';
      RETURN jsonb_build_object('success', true, 'status', 'pending', 'reserved_amount', v_tx.amount);
    END IF;
  END IF;

  RETURN jsonb_build_object('success', false, 'error', 'Unsupported wallet action.');
END;
$function$;

CREATE OR REPLACE FUNCTION public.sparkle_reserve_sms_otp_server(p_user_id uuid, p_request_id text, p_service_name text, p_country text, p_provider_cost numeric, p_server_id text, p_markup_percent numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_balance numeric(12,2);
  v_cost numeric(12,2);
  v_amount numeric(12,2);
  v_markup numeric(5,2);
  v_wallet_tx_id uuid;
  v_existing public.sparkle_sms_otp_orders%rowtype;
BEGIN
  IF p_user_id IS NULL OR p_request_id IS NULL OR length(trim(p_request_id)) = 0
     OR length(p_request_id) > 120 OR p_service_name IS NULL OR length(trim(p_service_name)) = 0
     OR p_provider_cost IS NULL OR p_provider_cost <= 0 THEN
    RETURN jsonb_build_object('success', false, 'message', 'Invalid number purchase details.');
  END IF;

  v_markup := CASE WHEN lower(trim(p_service_name)) = 'whatsapp' THEN 50.00 ELSE 75.00 END;
  IF lower(trim(p_server_id)) <> 'server1' OR p_markup_percent IS DISTINCT FROM v_markup THEN
    RETURN jsonb_build_object('success', false, 'message', 'Number price does not match the current Sparkle price.');
  END IF;
  IF lower(trim(p_country)) !~ '^[a-z0-9][a-z0-9-]{1,39}$' THEN
    RETURN jsonb_build_object('success', false, 'message', 'Choose a valid country from the live catalogue.');
  END IF;

  v_cost := round(p_provider_cost, 2);
  v_amount := round(v_cost * (1 + v_markup / 100), 2);
  IF v_cost <= 0 OR v_amount <= 0 OR v_amount > 1000000 THEN
    RETURN jsonb_build_object('success', false, 'message', 'Invalid number price.');
  END IF;

  -- Serialize same-wallet requests before checking the request id. This makes
  -- repeated calls reuse the exact reservation rather than racing the insert.
  SELECT balance INTO v_balance
  FROM public.wallets
  WHERE user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND OR v_balance IS NULL THEN
    RETURN jsonb_build_object('success', false, 'message', 'Wallet not found.');
  END IF;

  SELECT * INTO v_existing
  FROM public.sparkle_sms_otp_orders
  WHERE request_id = trim(p_request_id)
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.user_id = p_user_id
       AND lower(v_existing.service_name) = lower(trim(p_service_name))
       AND lower(v_existing.country) = lower(trim(p_country))
       AND v_existing.provider_cost = v_cost
       AND v_existing.amount = v_amount THEN
      RETURN jsonb_build_object(
        'success', false, 'duplicate', true, 'message',
        'This number request already exists. Check its status before retrying.',
        'status', v_existing.status
      );
    END IF;
    RETURN jsonb_build_object('success', false, 'duplicate', true, 'message', 'This request reference is already used.');
  END IF;

  IF v_balance < v_amount THEN
    RETURN jsonb_build_object('success', false, 'message', 'Insufficient wallet balance.');
  END IF;

  INSERT INTO public.sparkle_sms_otp_orders
    (user_id, request_id, service_name, country, amount, provider_cost, status)
  VALUES
    (p_user_id, trim(p_request_id), trim(p_service_name), lower(trim(p_country)),
     v_amount, v_cost, 'pending');

  UPDATE public.wallets
  SET balance = balance - v_amount, updated_at = now()
  WHERE user_id = p_user_id;

  INSERT INTO public.wallet_transactions
    (user_id, type, amount, service, reference, status, metadata)
  VALUES
    (p_user_id, 'debit', v_amount, 'sms_otp', trim(p_request_id), 'pending',
     jsonb_build_object(
       'service_name', trim(p_service_name),
       'country', lower(trim(p_country)),
       'provider_cost', v_cost,
       'markup_percent', v_markup,
       'server_id', 'server1',
       'stage', 'reserved',
       'reserved_amount', v_amount
     ))
  RETURNING id INTO v_wallet_tx_id;

  UPDATE public.sparkle_sms_otp_orders
  SET wallet_transaction_id = v_wallet_tx_id, updated_at = now()
  WHERE request_id = trim(p_request_id);

  RETURN jsonb_build_object(
    'success', true, 'status', 'pending', 'request_id', trim(p_request_id),
    'amount', v_amount, 'markup_percent', v_markup, 'server_id', 'server1'
  );
END;
$function$;


REVOKE ALL ON FUNCTION public.process_paystack_wallet_funding(uuid, text, numeric, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_paystack_wallet_funding(uuid, text, numeric, jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.sparkle_airtime_wallet_action(uuid, text, text, numeric, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sparkle_airtime_wallet_action(uuid, text, text, numeric, text, text, jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.sparkle_digital_wallet_action(uuid, text, text, numeric, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sparkle_digital_wallet_action(uuid, text, text, numeric, text, jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.sparkle_digital_wallet_action(uuid, text, text, numeric, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sparkle_digital_wallet_action(uuid, text, text, numeric, text, text, jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.sparkle_reserve_sms_otp_server(uuid, text, text, text, numeric, text, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sparkle_reserve_sms_otp_server(uuid, text, text, text, numeric, text, numeric) TO service_role;
