create or replace function public.sparkle_credit_paystack_deposit(
    p_user_id uuid,
    p_amount numeric,
    p_reference text,
    p_metadata jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing_id uuid;
begin
  if p_user_id is null or p_amount is null or p_amount <= 0 or coalesce(trim(p_reference), '') = '' then
    raise exception 'Invalid deposit details';
  end if;

  select id into v_existing_id
  from public.wallet_transactions
  where reference = p_reference
  limit 1;

  if v_existing_id is not null then
    return jsonb_build_object('success', true, 'duplicate', true);
  end if;

  update public.wallets
  set balance = balance + p_amount,
      updated_at = now()
  where user_id = p_user_id;

  if not found then
    raise exception 'Wallet not found';
  end if;

  insert into public.wallet_transactions
    (user_id, type, amount, service, reference, status, metadata)
  values
    (p_user_id, 'deposit', p_amount, 'Paystack Wallet Funding', p_reference, 'success', coalesce(p_metadata, '{}'::jsonb));

  return jsonb_build_object('success', true, 'duplicate', false);
end;
$$;

revoke all on function public.sparkle_credit_paystack_deposit(uuid, numeric, text, jsonb) from public, anon, authenticated;
grant execute on function public.sparkle_credit_paystack_deposit(uuid, numeric, text, jsonb) to service_role;
