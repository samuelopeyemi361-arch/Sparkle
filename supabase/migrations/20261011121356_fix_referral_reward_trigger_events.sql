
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
  v_balance_before numeric(12,2);
  v_debit numeric(12,2);
begin
  if new.type <> 'debit' then return new; end if;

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
    from public.profiles p where p.id = new.user_id;

    if v_referrer is null or v_referrer = new.user_id then return new; end if;

    v_reward := round(new.amount * 0.05, 2);
    if v_reward <= 0 then return new; end if;

    insert into public.sparkle_referral_rewards
      (referrer_user_id, referred_user_id, source_transaction_id, purchase_amount, reward_rate, reward_amount, status)
    values (v_referrer, new.user_id, new.id, new.amount, 5.00, v_reward, 'credited')
    on conflict (source_transaction_id) do nothing;

    if found then
      insert into public.wallets(user_id, balance) values (v_referrer, 0)
      on conflict (user_id) do nothing;
      update public.wallets set balance=balance+v_reward, updated_at=now()
      where user_id=v_referrer;

      insert into public.wallet_transactions
        (user_id,type,amount,service,reference,status,metadata)
      values (v_referrer,'credit',v_reward,'Referral Reward','REFERRAL-'||new.id::text,'successful',
        jsonb_build_object('source_transaction_id',new.id,'referred_user_id',new.user_id,'reward_rate',5));
    end if;

  elsif new.status = 'refunded' then
    select * into v_existing from public.sparkle_referral_rewards
    where source_transaction_id=new.id for update;

    if found and v_existing.status='credited' then
      select balance into v_balance_before from public.wallets
      where user_id=v_existing.referrer_user_id for update;
      v_debit := least(coalesce(v_balance_before,0),v_existing.reward_amount);

      update public.sparkle_referral_rewards
      set status='reversed',reversed_at=now() where id=v_existing.id;

      update public.wallets set balance=balance-v_debit,updated_at=now()
      where user_id=v_existing.referrer_user_id;

      if v_debit > 0 then
        insert into public.wallet_transactions
          (user_id,type,amount,service,reference,status,metadata)
        values (v_existing.referrer_user_id,'debit',v_debit,'Referral Reward Reversal',
          'REFERRAL-REVERSAL-'||new.id::text,'successful',
          jsonb_build_object('source_transaction_id',new.id,'reward_id',v_existing.id));
      end if;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists sparkle_referral_reward_on_wallet_transaction on public.wallet_transactions;
drop trigger if exists sparkle_referral_reward_after_insert on public.wallet_transactions;
drop trigger if exists sparkle_referral_reward_after_status_update on public.wallet_transactions;
create trigger sparkle_referral_reward_after_insert
after insert on public.wallet_transactions
for each row execute function public.sparkle_process_referral_reward();
create trigger sparkle_referral_reward_after_status_update
after update of status on public.wallet_transactions
for each row when (old.status is distinct from new.status)
execute function public.sparkle_process_referral_reward();
revoke all on function public.sparkle_process_referral_reward() from public, anon, authenticated;
