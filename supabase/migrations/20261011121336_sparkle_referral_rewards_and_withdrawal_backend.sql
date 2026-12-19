
create or replace function public.sparkle_process_referral_reward()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_referrer uuid;
  v_reward numeric(12,2);
  v_existing public.sparkle_referral_rewards%rowtype;
  v_debit numeric(12,2);
begin
  if new.type <> 'debit' then
    return new;
  end if;

  if new.status = 'successful' then
    if lower(coalesce(new.service,'')) in ('wallet funding','paystack wallet funding','referral earnings withdrawal')
       or lower(coalesce(new.service,'')) like '%refund%' then
      return new;
    end if;

    if lower(coalesce(new.service,'')) not in ('airtime','data','electricity')
       and lower(coalesce(new.service,'')) not like '%sms otp%'
       and lower(coalesce(new.service,'')) not like '%recharge%pin%' then
      return new;
    end if;

    select p.referred_by into v_referrer
    from public.profiles p
    where p.id = new.user_id;

    if v_referrer is null or v_referrer = new.user_id then
      return new;
    end if;

    v_reward := round(new.amount * 0.05, 2);
    if v_reward <= 0 then return new; end if;

    insert into public.sparkle_referral_rewards
      (referrer_user_id, referred_user_id, source_transaction_id,
       purchase_amount, reward_rate, reward_amount, status)
    values
      (v_referrer, new.user_id, new.id, new.amount, 5.00, v_reward, 'credited')
    on conflict (source_transaction_id) do nothing;

    if found then
      insert into public.wallets(user_id, balance)
      values (v_referrer, 0)
      on conflict (user_id) do nothing;

      update public.wallets
      set balance = balance + v_reward, updated_at = now()
      where user_id = v_referrer;

      insert into public.wallet_transactions
        (user_id, type, amount, service, reference, status, metadata)
      values
        (v_referrer, 'credit', v_reward, 'Referral Reward',
         'REFERRAL-' || new.id::text, 'successful',
         jsonb_build_object('source_transaction_id', new.id,
                            'referred_user_id', new.user_id,
                            'reward_rate', 5));
    end if;

  elsif new.status = 'refunded' then
    select * into v_existing
    from public.sparkle_referral_rewards
    where source_transaction_id = new.id
    for update;

    if found and v_existing.status = 'credited' then
      update public.sparkle_referral_rewards
      set status = 'reversed', reversed_at = now()
      where id = v_existing.id;

      update public.wallets
      set balance = balance - least(balance, v_existing.reward_amount),
          updated_at = now()
      where user_id = v_existing.referrer_user_id
      returning least(v_existing.reward_amount, greatest(0, balance)) into v_debit;

      if coalesce(v_debit,0) > 0 then
        insert into public.wallet_transactions
          (user_id, type, amount, service, reference, status, metadata)
        values
          (v_existing.referrer_user_id, 'debit', v_debit, 'Referral Reward Reversal',
           'REFERRAL-REVERSAL-' || new.id::text, 'successful',
           jsonb_build_object('source_transaction_id', new.id,
                              'reward_id', v_existing.id));
      end if;
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists sparkle_referral_reward_on_wallet_transaction on public.wallet_transactions;
create trigger sparkle_referral_reward_on_wallet_transaction
after insert or update of status on public.wallet_transactions
for each row execute function public.sparkle_process_referral_reward();

revoke all on function public.sparkle_process_referral_reward() from public, anon, authenticated;

create or replace function public.sparkle_withdraw_referral_earnings(
  p_user_id uuid,
  p_amount numeric,
  p_request_id text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_wallet public.wallets%rowtype;
  v_available numeric(12,2);
  v_withdrawal_id uuid;
  v_tx_id uuid;
  v_reference text;
begin
  if p_user_id is null or p_amount is null or p_amount < 1000
     or p_amount <> round(p_amount,2)
     or p_request_id is null
     or p_request_id !~ '^[a-zA-Z0-9_-]{8,100}$' then
    return jsonb_build_object('success',false,'message','Withdrawal must be at least ₦1,000 with a valid request ID.');
  end if;

  select * into v_wallet
  from public.wallets
  where user_id = p_user_id
  for update;

  if not found then
    return jsonb_build_object('success',false,'message','Sparkle wallet not found.');
  end if;

  if exists (
    select 1 from public.sparkle_referral_withdrawals
    where user_id = p_user_id and id::text = p_request_id
  ) then
    return jsonb_build_object('success',false,'message','This withdrawal request was already processed.');
  end if;

  select
    coalesce((select sum(reward_amount) from public.sparkle_referral_rewards
      where referrer_user_id=p_user_id and status='credited'),0)
    - coalesce((select sum(amount) from public.sparkle_referral_withdrawals
      where user_id=p_user_id and status='completed'),0)
  into v_available;

  if p_amount > v_available then
    return jsonb_build_object('success',false,'message','Insufficient available referral earnings.','available',greatest(v_available,0));
  end if;

  v_reference := 'REF-WD-' || p_request_id;

  if exists (select 1 from public.wallet_transactions where reference=v_reference) then
    return jsonb_build_object('success',false,'message','This withdrawal reference already exists.');
  end if;

  insert into public.wallet_transactions
    (user_id,type,amount,service,reference,status,metadata)
  values
    (p_user_id,'credit',p_amount,'Referral Earnings Withdrawal',v_reference,'successful',
     jsonb_build_object('source','referral_earnings','request_id',p_request_id))
  returning id into v_tx_id;

  update public.wallets
  set balance=balance+p_amount, updated_at=now()
  where user_id=p_user_id;

  insert into public.sparkle_referral_withdrawals
    (user_id,amount,status,wallet_transaction_id,completed_at)
  values
    (p_user_id,p_amount,'completed',v_tx_id,now())
  returning id into v_withdrawal_id;

  return jsonb_build_object('success',true,'amount',p_amount,'withdrawal_id',v_withdrawal_id,'wallet_transaction_id',v_tx_id);
end;
$$;

revoke all on function public.sparkle_withdraw_referral_earnings(uuid,numeric,text) from public, anon, authenticated;
grant execute on function public.sparkle_withdraw_referral_earnings(uuid,numeric,text) to service_role;
