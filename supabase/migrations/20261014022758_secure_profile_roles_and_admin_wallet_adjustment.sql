
-- Prevent users from promoting themselves by updating their own profile role.
REVOKE UPDATE ON TABLE public.profiles FROM authenticated;
GRANT UPDATE (full_name, phone, first_name, last_name, username) ON TABLE public.profiles TO authenticated;

-- Atomic, auditable wallet adjustment. Only the server-side service role may execute it,
-- and the supplied administrator ID must currently hold the admin role.
CREATE OR REPLACE FUNCTION public.sparkle_admin_adjust_wallet(
  p_admin_id uuid,
  p_target_user_id uuid,
  p_amount numeric,
  p_reason text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_balance numeric;
  v_after numeric;
  v_reference text;
  v_reason text;
BEGIN
  IF p_admin_id IS NULL OR p_target_user_id IS NULL THEN
    RAISE EXCEPTION 'Administrator and customer are required';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles WHERE id = p_admin_id AND role = 'admin'
  ) THEN
    RAISE EXCEPTION 'Administrator access required';
  END IF;
  IF p_amount IS NULL OR p_amount = 0 OR abs(p_amount) > 10000000 THEN
    RAISE EXCEPTION 'Adjustment must be non-zero and no greater than ₦10,000,000';
  END IF;
  v_reason := left(trim(coalesce(p_reason, '')), 240);
  IF length(v_reason) < 4 THEN
    RAISE EXCEPTION 'Enter a clear reason of at least 4 characters';
  END IF;

  SELECT balance INTO v_balance
  FROM public.wallets
  WHERE user_id = p_target_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Customer wallet not found';
  END IF;

  v_after := round(v_balance + p_amount, 2);
  IF v_after < 0 THEN
    RAISE EXCEPTION 'Adjustment cannot make the wallet balance negative';
  END IF;

  UPDATE public.wallets
  SET balance = v_after, updated_at = now()
  WHERE user_id = p_target_user_id;

  v_reference := 'ADM-' || replace(gen_random_uuid()::text, '-', '');
  INSERT INTO public.wallet_transactions
    (user_id, type, amount, service, reference, status, metadata)
  VALUES
    (p_target_user_id,
     CASE WHEN p_amount > 0 THEN 'credit' ELSE 'debit' END,
     abs(round(p_amount, 2)),
     'Admin wallet adjustment',
     v_reference,
     'success',
     jsonb_build_object(
       'admin_user_id', p_admin_id,
       'reason', v_reason,
       'balance_before', v_balance,
       'balance_after', v_after,
       'source', 'sparkle_admin_panel'
     ));

  RETURN jsonb_build_object(
    'success', true,
    'reference', v_reference,
    'balance_before', v_balance,
    'balance_after', v_after,
    'adjustment', round(p_amount, 2)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.sparkle_admin_adjust_wallet(uuid, uuid, numeric, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sparkle_admin_adjust_wallet(uuid, uuid, numeric, text) TO service_role;
