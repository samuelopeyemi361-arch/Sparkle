create schema if not exists private;

create table if not exists private.resellcodes_order_secrets (
  reference text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  order_type text not null check (order_type in ('gift_card', 'topup')),
  supplier_order_number text,
  supplier_status text,
  delivered_codes jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);

revoke all on schema private from public, anon, authenticated;
grant usage on schema private to service_role;
revoke all on table private.resellcodes_order_secrets from public, anon, authenticated;
grant select, insert, update, delete on table private.resellcodes_order_secrets to service_role;


create or replace function public.sparkle_digital_wallet_action(
  p_user_id uuid,
  p_action text,
  p_reference text,
  p_amount numeric,
  p_service text,
  p_phone text default null,
  p_metadata jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_wallet public.wallets%rowtype;
  v_tx public.wallet_transactions%rowtype;
begin
  if p_user_id is null or p_reference is null or length(trim(p_reference)) < 8 then
    return jsonb_build_object('success', false, 'error', 'Invalid purchase reference.');
  end if;

  if lower(trim(coalesce(p_service, ''))) not in ('gift card', 'game & app top up', 'telegram top up', 'telegram stars', 'telegram premium') then
    return jsonb_build_object('success', false, 'error', 'Unsupported digital service.');
  end if;

  if p_action = 'reserve' then
    if p_amount is null or p_amount < 1 or p_amount > 1000000 then
      return jsonb_build_object('success', false, 'error', 'Invalid digital purchase amount.');
    end if;

    -- Lock the wallet before checking the reference. Concurrent calls for the
    -- same user therefore serialize before either can insert a debit.
    select * into v_wallet
      from public.wallets
      where user_id = p_user_id
      for update;
    if not found then
      return jsonb_build_object('success', false, 'error', 'Sparkle wallet was not found.');
    end if;

    select * into v_tx
      from public.wallet_transactions
      where reference = p_reference
      for update;
    if found then
      if v_tx.user_id = p_user_id
         and v_tx.service = p_service
         and v_tx.amount = p_amount then
        return jsonb_build_object('success', true, 'duplicate', true, 'status', v_tx.status);
      end if;
      return jsonb_build_object('success', false, 'error', 'Reference already used.');
    end if;

    if coalesce(v_wallet.balance, 0) < p_amount then
      return jsonb_build_object('success', false, 'error', 'Insufficient Sparkle wallet balance.');
    end if;

    update public.wallets
      set balance = balance - p_amount, updated_at = now()
      where user_id = p_user_id;

    insert into public.wallet_transactions
      (user_id, type, amount, service, reference, status, metadata)
    values
      (p_user_id, 'debit', p_amount, p_service, p_reference, 'pending',
       coalesce(p_metadata, '{}'::jsonb) || jsonb_build_object('phone', p_phone, 'stage', 'reserved'));

    return jsonb_build_object('success', true, 'status', 'pending');
  elsif p_action in ('success', 'failure', 'pending') then
    select * into v_tx
      from public.wallet_transactions
      where reference = p_reference
      for update;
    if not found or v_tx.user_id <> p_user_id or v_tx.service <> p_service then
      return jsonb_build_object('success', false, 'error', 'Purchase reference was not found.');
    end if;

    if v_tx.status in ('successful', 'refunded', 'failed') then
      return jsonb_build_object('success', true, 'duplicate', true, 'status', v_tx.status);
    end if;

    if p_action = 'success' then
      update public.wallet_transactions
        set status = 'successful',
            metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_metadata, '{}'::jsonb) || jsonb_build_object('stage', 'completed')
        where reference = p_reference;
      return jsonb_build_object('success', true, 'status', 'successful');
    elsif p_action = 'failure' then
      update public.wallets
        set balance = balance + v_tx.amount, updated_at = now()
        where user_id = p_user_id;
      update public.wallet_transactions
        set status = 'refunded',
            metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_metadata, '{}'::jsonb) || jsonb_build_object('stage', 'refunded')
        where reference = p_reference;
      return jsonb_build_object('success', true, 'status', 'refunded');
    else
      update public.wallet_transactions
        set status = 'pending',
            metadata = coalesce(metadata, '{}'::jsonb) || coalesce(p_metadata, '{}'::jsonb) || jsonb_build_object('stage', 'provider_pending')
        where reference = p_reference;
      return jsonb_build_object('success', true, 'status', 'pending');
    end if;
  end if;

  return jsonb_build_object('success', false, 'error', 'Unsupported wallet action.');
end;
$function$;

revoke all on function public.sparkle_digital_wallet_action(uuid, text, text, numeric, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.sparkle_digital_wallet_action(uuid, text, text, numeric, text, text, jsonb) to service_role;
