REVOKE INSERT, UPDATE ON TABLE public.profiles FROM authenticated;

GRANT INSERT (
  id,
  email,
  first_name,
  last_name,
  full_name,
  phone,
  username,
  referral_code
) ON TABLE public.profiles TO authenticated;

GRANT UPDATE (
  id,
  email,
  first_name,
  last_name,
  full_name,
  phone,
  username,
  referral_code
) ON TABLE public.profiles TO authenticated;
