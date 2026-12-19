
REVOKE ALL ON FUNCTION public.sparkle_notify_wallet_transaction() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sparkle_notify_wallet_transaction() FROM anon, authenticated;

-- This RPC is intentionally public to support pre-signup username/referral checks.
-- Keep anonymous registration working, but remove unnecessary signed-in/public grants.
REVOKE ALL ON FUNCTION public.sparkle_check_signup(text, text) FROM PUBLIC, authenticated;
GRANT EXECUTE ON FUNCTION public.sparkle_check_signup(text, text) TO anon;

-- Index the creator foreign key used by administrative override rows.
CREATE INDEX IF NOT EXISTS sparkle_number_delivery_rate_overrides_created_by_idx
  ON public.sparkle_number_delivery_rate_overrides (created_by);
