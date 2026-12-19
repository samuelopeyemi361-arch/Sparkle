
CREATE INDEX IF NOT EXISTS profiles_referred_by_idx
  ON public.profiles (referred_by);

CREATE INDEX IF NOT EXISTS sparkle_admin_audit_logs_actor_user_id_idx
  ON public.sparkle_admin_audit_logs (actor_user_id);

CREATE INDEX IF NOT EXISTS sparkle_admin_audit_logs_target_user_id_idx
  ON public.sparkle_admin_audit_logs (target_user_id);

CREATE INDEX IF NOT EXISTS sparkle_fleexa_smsotp_orders_wallet_transaction_id_idx
  ON public.sparkle_fleexa_smsotp_orders (wallet_transaction_id);

CREATE INDEX IF NOT EXISTS sparkle_referral_withdrawals_wallet_transaction_id_idx
  ON public.sparkle_referral_withdrawals (wallet_transaction_id);

CREATE INDEX IF NOT EXISTS sparkle_sms_otp_orders_user_id_idx
  ON public.sparkle_sms_otp_orders (user_id);
