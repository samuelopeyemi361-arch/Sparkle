
alter table public.sparkle_fleexa_smsotp_orders
  add column if not exists provider_price_ngn numeric;

alter table public.sparkle_fleexa_smsotp_orders
  alter column provider_price_usd drop not null;

create or replace function public.sparkle_reserve_fleexa_smsotp(
  p_user_id uuid,
  p_request_id text,
  p_service_name text,
  p_provider_price_usd numeric,
  p_provider_cost_ngn numeric,
  p_selling_price_ngn numeric
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  w public.wallets%rowtype;
  existing public.sparkle_fleexa_smsotp_orders%rowtype;
begin
  if p_user_id is null
    or coalesce(length(p_request_id),0)<8
    or coalesce(length(p_request_id),0)>120
    or coalesce(length(trim(p_service_name)),0)=0
    or length(p_service_name)>100
    or p_provider_cost_ngn is null
    or p_provider_cost_ngn<=0
    or p_selling_price_ngn is null
    or p_selling_price_ngn<=0
    or p_selling_price_ngn<p_provider_cost_ngn
  then
    return jsonb_build_object('success',false,'message','Invalid purchase details.');
  end if;

  select * into w
  from public.wallets
  where user_id=p_user_id
  for update;

  if not found then
    return jsonb_build_object('success',false,'message','Sparkle wallet not found.');
  end if;

  select * into existing
  from public.sparkle_fleexa_smsotp_orders
  where user_id=p_user_id and request_id=p_request_id;

  if found then
    return jsonb_build_object(
      'success',false,'duplicate',true,'status',existing.status,
      'message','This purchase reference already exists. Check the order before retrying.'
    );
  end if;

  if coalesce(w.balance,0)<p_selling_price_ngn then
    return jsonb_build_object('success',false,'message','Insufficient Sparkle wallet balance.');
  end if;

  update public.wallets
  set balance=balance-p_selling_price_ngn,updated_at=now()
  where user_id=p_user_id;

  insert into public.sparkle_fleexa_smsotp_orders(
    user_id,request_id,service_name,provider_price_usd,provider_price_ngn,
    provider_cost_ngn,selling_price_ngn,status
  ) values (
    p_user_id,p_request_id,trim(p_service_name),null,p_provider_cost_ngn,
    p_provider_cost_ngn,p_selling_price_ngn,'pending'
  );

  insert into public.wallet_transactions(
    user_id,type,amount,service,reference,status
  ) values (
    p_user_id,'debit',p_selling_price_ngn,
    'SMS OTP - '||trim(p_service_name),p_request_id,'pending'
  );

  return jsonb_build_object(
    'success',true,'status','pending',
    'selling_price_ngn',p_selling_price_ngn
  );
end
$function$;
