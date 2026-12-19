-- Optimize existing owner-only policies without changing row ownership rules.
DROP POLICY IF EXISTS "Users can view own profile" ON public.profiles;
CREATE POLICY "Users can view own profile" ON public.profiles
  FOR SELECT TO authenticated
  USING (id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "Users can update own profile" ON public.profiles;
CREATE POLICY "Users can update own profile" ON public.profiles
  FOR UPDATE TO authenticated
  USING (id = (SELECT auth.uid()))
  WITH CHECK (id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "Users can view own wallet" ON public.wallets;
CREATE POLICY "Users can view own wallet" ON public.wallets
  FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "Users can view own transactions" ON public.wallet_transactions;
CREATE POLICY "Users can view own transactions" ON public.wallet_transactions
  FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "Users can view own dedicated account" ON public.paystack_dedicated_accounts;
CREATE POLICY "Users can view own dedicated account" ON public.paystack_dedicated_accounts
  FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "Users can view own SMS OTP orders" ON public.sparkle_sms_otp_orders;
CREATE POLICY "Users can view own SMS OTP orders" ON public.sparkle_sms_otp_orders
  FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()));

-- Keep the pre-registration availability/referral check callable before login,
-- but explicitly deny inherited PUBLIC execution.
REVOKE EXECUTE ON FUNCTION public.sparkle_check_signup(text, text) FROM PUBLIC, authenticated;
GRANT EXECUTE ON FUNCTION public.sparkle_check_signup(text, text) TO anon, service_role;

-- Referral count is private to signed-in users; the function also checks auth.uid().
REVOKE EXECUTE ON FUNCTION public.sparkle_count_referred_users() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sparkle_count_referred_users() TO authenticated, service_role;
