
-- Remove direct client-side mutation of financial ledgers and balances.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.wallets FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.wallet_transactions FROM anon, authenticated;
GRANT SELECT ON TABLE public.wallets TO authenticated;
GRANT SELECT ON TABLE public.wallet_transactions TO authenticated;

-- A profile owner may edit ordinary contact/display fields, never privilege/referral ownership fields.
REVOKE ALL ON TABLE public.profiles FROM anon;
REVOKE INSERT, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.profiles FROM authenticated;
REVOKE UPDATE ON TABLE public.profiles FROM authenticated;
GRANT SELECT ON TABLE public.profiles TO authenticated;
GRANT UPDATE (full_name, phone, email, first_name, last_name, username) ON TABLE public.profiles TO authenticated;

-- Dedicated bank details are readable by their owner, but client writes remain server-side.
REVOKE ALL ON TABLE public.paystack_dedicated_accounts FROM anon, authenticated;
GRANT SELECT ON TABLE public.paystack_dedicated_accounts TO authenticated;

-- Private PIN/order/audit tables are server-side only; customers cannot write or read them directly.
REVOKE ALL ON TABLE public.sparkle_transaction_pins FROM anon, authenticated;
REVOKE ALL ON TABLE public.sparkle_recharge_pin_orders FROM anon, authenticated;
REVOKE ALL ON TABLE public.sparkle_admin_audit_logs FROM anon, authenticated;
REVOKE ALL ON TABLE public.sparkle_fleexa_smsotp_orders FROM anon, authenticated;
GRANT ALL ON TABLE public.sparkle_transaction_pins TO service_role;
GRANT ALL ON TABLE public.sparkle_recharge_pin_orders TO service_role;
GRANT ALL ON TABLE public.sparkle_admin_audit_logs TO service_role;
GRANT ALL ON TABLE public.sparkle_fleexa_smsotp_orders TO service_role;

-- SMS order history is exposed only through the authenticated edge-function path.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.sparkle_sms_otp_orders FROM anon, authenticated;
GRANT SELECT ON TABLE public.sparkle_sms_otp_orders TO authenticated;

-- The fee policy is below 20,000 = 3%; 20,000 and above = 2%.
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
  v_fee := round(p_gross_amount * CASE WHEN p_gross_amount < 20000 THEN 0.03 ELSE 0.02 END, 2);
  v_net := round(p_gross_amount - v_fee, 2);
  INSERT INTO public.wallet_transactions
    (user_id, type, amount, service, reference, status, metadata)
  VALUES
    (p_user_id, 'credit', v_net, 'Paystack Wallet Funding', p_reference, 'successful',
      COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object('gross_amount', p_gross_amount, 'bank_fee', v_fee, 'net_amount', v_net))
  ON CONFLICT (reference) DO NOTHING RETURNING id INTO v_transaction_id;
  IF v_transaction_id IS NULL THEN RETURN jsonb_build_object('processed', false, 'duplicate', true); END IF;
  UPDATE public.wallets SET balance = balance + v_net, updated_at = now() WHERE user_id = p_user_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Wallet not found for Paystack funding'; END IF;
  RETURN jsonb_build_object('processed', true, 'duplicate', false, 'gross_amount', p_gross_amount, 'fee', v_fee, 'net_amount', v_net);
END;
$function$;
