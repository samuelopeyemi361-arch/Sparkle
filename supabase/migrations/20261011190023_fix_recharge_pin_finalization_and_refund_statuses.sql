
CREATE OR REPLACE FUNCTION public.sparkle_finish_recharge_pin(
    p_user_id uuid,
    p_request_id text,
    p_status text,
    p_provider_response jsonb DEFAULT NULL::jsonb,
    p_error text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_order public.sparkle_recharge_pin_orders%rowtype;
    v_existing_refund public.wallet_transactions%rowtype;
    v_updated_tx uuid;
    v_refund_reference text;
    v_refund_created boolean := false;
BEGIN
    IF p_user_id IS NULL OR p_request_id IS NULL OR length(trim(p_request_id)) = 0 THEN
        RAISE EXCEPTION 'Missing order reference';
    END IF;

    IF p_status NOT IN ('success', 'failed', 'unknown') THEN
        RAISE EXCEPTION 'Invalid final status';
    END IF;

    SELECT * INTO v_order
    FROM public.sparkle_recharge_pin_orders
    WHERE user_id = p_user_id AND request_id = p_request_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Order not found';
    END IF;

    IF v_order.status IN ('success', 'failed') THEN
        RETURN jsonb_build_object(
            'success', true,
            'status', v_order.status,
            'message', 'Order already finalized'
        );
    END IF;

    IF p_status = 'success' THEN
        IF lower(coalesce(p_provider_response->>'status', '')) <> 'success'
           OR coalesce((p_provider_response->>'delivered')::integer, -1) <> v_order.quantity
           OR jsonb_typeof(p_provider_response->'pins') <> 'array'
           OR jsonb_array_length(coalesce(p_provider_response->'pins', '[]'::jsonb)) <> v_order.quantity THEN
            RAISE EXCEPTION 'Provider response does not confirm delivery of all requested PINs';
        END IF;

        UPDATE public.wallet_transactions
        SET status = 'successful',
            metadata = coalesce(metadata, '{}'::jsonb)
                || jsonb_build_object(
                    'final_status', 'success',
                    'provider_response', p_provider_response
                )
        WHERE id = v_order.wallet_transaction_id
          AND user_id = p_user_id
        RETURNING id INTO v_updated_tx;

        IF v_updated_tx IS NULL THEN
            RAISE EXCEPTION 'Original wallet debit not found';
        END IF;

    ELSIF p_status = 'failed' THEN
        IF v_order.wallet_transaction_id IS NULL THEN
            RAISE EXCEPTION 'Order has no wallet debit to refund';
        END IF;

        v_refund_reference := p_request_id || ':refund';

        SELECT * INTO v_existing_refund
        FROM public.wallet_transactions
        WHERE reference = v_refund_reference
        FOR UPDATE;

        IF FOUND THEN
            IF v_existing_refund.user_id <> p_user_id
               OR v_existing_refund.type <> 'credit'
               OR v_existing_refund.amount <> v_order.amount
               OR v_existing_refund.service <> 'recharge_pin_refund' THEN
                RAISE EXCEPTION 'Refund reference conflicts with another transaction';
            END IF;
        ELSE
            INSERT INTO public.wallet_transactions (
                user_id, type, amount, service, reference, status, metadata
            ) VALUES (
                p_user_id, 'credit', v_order.amount, 'recharge_pin_refund',
                v_refund_reference, 'successful',
                jsonb_build_object(
                    'request_id', p_request_id,
                    'reason', coalesce(p_error, 'Provider confirmed failure'),
                    'provider_response', p_provider_response
                )
            );

            UPDATE public.wallets
            SET balance = balance + v_order.amount, updated_at = now()
            WHERE user_id = p_user_id;

            IF NOT FOUND THEN
                RAISE EXCEPTION 'Wallet not found while refunding order';
            END IF;

            v_refund_created := true;
        END IF;

        UPDATE public.wallet_transactions
        SET status = 'refunded',
            metadata = coalesce(metadata, '{}'::jsonb)
                || jsonb_build_object(
                    'final_status', 'failed',
                    'refund_reference', v_refund_reference,
                    'provider_response', p_provider_response,
                    'error', p_error
                )
        WHERE id = v_order.wallet_transaction_id
          AND user_id = p_user_id
        RETURNING id INTO v_updated_tx;

        IF v_updated_tx IS NULL THEN
            RAISE EXCEPTION 'Original wallet debit not found';
        END IF;
    END IF;
    -- unknown: retain the reservation; do not refund on an ambiguous result.

    UPDATE public.sparkle_recharge_pin_orders
    SET status = p_status,
        provider_response = p_provider_response,
        error_message = p_error,
        updated_at = now()
    WHERE user_id = p_user_id AND request_id = p_request_id;

    RETURN jsonb_build_object(
        'success', true,
        'status', p_status,
        'refund_created', v_refund_created
    );
END;
$function$;
