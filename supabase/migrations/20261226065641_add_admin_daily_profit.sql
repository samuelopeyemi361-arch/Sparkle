CREATE OR REPLACE FUNCTION public.sparkle_admin_daily_profit(p_from_date date, p_to_date date)
 RETURNS TABLE(profit_day date, deposit_count bigint, deposit_gross numeric, deposit_fee numeric, paystack_cost numeric, deposit_profit numeric, deposit_unverified bigint, data_orders bigint, data_sales numeric, data_supplier_cost numeric, data_profit numeric, data_unverified bigint, data_plans jsonb, virtual_number_orders bigint, virtual_number_sales numeric, virtual_number_cost numeric, virtual_number_profit numeric, virtual_number_unverified bigint, virtual_number_services jsonb, total_profit numeric)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog', 'public'
AS $function$
begin
  if p_from_date is null or p_to_date is null or p_to_date < p_from_date then
    raise exception 'Choose a valid daily profit date range.';
  end if;
  if p_to_date - p_from_date > 365 then
    raise exception 'Daily profit date range cannot exceed 366 days.';
  end if;

  return query
  with days as (
    select generate_series(p_from_date, p_to_date, interval '1 day')::date as day
  ),
  ledger as (
    select
      (wt.created_at at time zone 'Africa/Lagos')::date as day,
      wt.type,
      wt.service,
      wt.status,
      wt.amount::numeric as amount,
      coalesce(wt.metadata, '{}'::jsonb) as metadata
    from public.wallet_transactions wt
    where wt.created_at >= ((p_from_date::timestamp) at time zone 'Africa/Lagos')
      and wt.created_at < (((p_to_date + 1)::timestamp) at time zone 'Africa/Lagos')
      and wt.status = 'successful'
  ),
  deposit_raw as (
    select
      l.day,
      l.amount,
      case
        when coalesce(l.metadata->>'gross_amount','') ~ '^[0-9]+([.][0-9]+)?$'
          then (l.metadata->>'gross_amount')::numeric
        else null
      end as gross_meta,
      case
        when coalesce(l.metadata->>'fee_amount','') ~ '^[0-9]+([.][0-9]+)?$'
          then (l.metadata->>'fee_amount')::numeric
        when coalesce(l.metadata->>'sparkle_bank_fee_amount','') ~ '^[0-9]+([.][0-9]+)?$'
          then (l.metadata->>'sparkle_bank_fee_amount')::numeric
        when coalesce(l.metadata->>'bank_fee','') ~ '^[0-9]+([.][0-9]+)?$'
          then (l.metadata->>'bank_fee')::numeric
        else null
      end as fee_meta,
      case
        when coalesce(l.metadata->>'fee_percent','') ~ '^[0-9]+([.][0-9]+)?$'
          then (l.metadata->>'fee_percent')::numeric
        when coalesce(l.metadata->>'sparkle_bank_fee_percent','') ~ '^[0-9]+([.][0-9]+)?$'
          then (l.metadata->>'sparkle_bank_fee_percent')::numeric
        else null
      end as fee_percent_meta
    from ledger l
    where l.type = 'credit'
      and l.service = 'Paystack Wallet Funding'
  ),
  deposit_calc as (
    select
      day,
      amount,
      coalesce(
        gross_meta,
        case when fee_meta is not null then amount + fee_meta end,
        case
          when fee_percent_meta > 0 and fee_percent_meta < 100
            then round(amount / (1 - fee_percent_meta / 100), 2)
          else null
        end
      ) as gross_value,
      coalesce(
        fee_meta,
        case
          when gross_meta is not null then round(gross_meta - amount, 2)
          when fee_percent_meta > 0 and fee_percent_meta < 100
            then round(amount / (1 - fee_percent_meta / 100) - amount, 2)
          else null
        end
      ) as fee_value
    from deposit_raw
  ),
  deposit_day as (
    select
      day,
      count(*)::bigint as deposit_count,
      coalesce(round(sum(gross_value) filter (where gross_value is not null), 2), 0) as deposit_gross,
      coalesce(round(sum(fee_value) filter (where fee_value is not null), 2), 0) as deposit_fee,
      coalesce(round(sum(round(gross_value * 0.01, 2)) filter (where gross_value is not null), 2), 0) as paystack_cost,
      coalesce(round(sum(round(fee_value - round(gross_value * 0.01, 2), 2))
        filter (where gross_value is not null and fee_value is not null), 2), 0) as deposit_profit,
      count(*) filter (where gross_value is null or fee_value is null)::bigint as deposit_unverified
    from deposit_calc
    group by day
  ),
  data_raw as (
    select
      l.day,
      l.amount,
      coalesce(nullif(l.metadata->>'plan_name',''), nullif(l.metadata->>'service_label',''),
        nullif(l.metadata->>'provider_service',''), 'Data plan') as plan_name,
      coalesce(nullif(l.metadata->>'network',''), 'Other') as network,
      case
        when coalesce(l.metadata #>> '{provider_response,amountPaid}','') ~ '^[0-9]+([.][0-9]+)?$'
          then round((l.metadata #>> '{provider_response,amountPaid}')::numeric, 2)
        when coalesce(l.metadata #>> '{provider_response,data,amountPaid}','') ~ '^[0-9]+([.][0-9]+)?$'
          then round((l.metadata #>> '{provider_response,data,amountPaid}')::numeric, 2)
        when coalesce(l.metadata->>'provider_cost','') ~ '^[0-9]+([.][0-9]+)?$'
          then round((l.metadata->>'provider_cost')::numeric, 2)
        when coalesce(l.metadata->>'provider_cost_ngn','') ~ '^[0-9]+([.][0-9]+)?$'
          then round((l.metadata->>'provider_cost_ngn')::numeric, 2)
        else null
      end as supplier_cost
    from ledger l
    where l.type = 'debit'
      and l.service = 'Data'
  ),
  data_day as (
    select
      day,
      count(*)::bigint as data_orders,
      coalesce(round(sum(amount), 2), 0) as data_sales,
      coalesce(round(sum(supplier_cost) filter (where supplier_cost is not null), 2), 0) as data_supplier_cost,
      coalesce(round(sum(round(amount - supplier_cost, 2))
        filter (where supplier_cost is not null), 2), 0) as data_profit,
      count(*) filter (where supplier_cost is null)::bigint as data_unverified
    from data_raw
    group by day
  ),
  data_plan_day as (
    select
      day, network, plan_name,
      count(*)::bigint as orders,
      coalesce(round(sum(amount), 2), 0) as sales,
      coalesce(round(sum(supplier_cost) filter (where supplier_cost is not null), 2), 0) as supplier_cost,
      coalesce(round(sum(round(amount - supplier_cost, 2))
        filter (where supplier_cost is not null), 2), 0) as profit,
      count(*) filter (where supplier_cost is null)::bigint as unverified_orders
    from data_raw
    group by day, network, plan_name
  ),
  number_raw as (
    select
      l.day,
      l.amount,
      coalesce(nullif(l.metadata->>'service_name',''), 'Virtual Number') as service_name,
      coalesce(nullif(l.metadata->>'country',''), 'Unknown') as country,
      case
        when coalesce(l.metadata->>'provider_cost','') ~ '^[0-9]+([.][0-9]+)?$'
          then round((l.metadata->>'provider_cost')::numeric, 2)
        when coalesce(l.metadata->>'provider_cost_ngn','') ~ '^[0-9]+([.][0-9]+)?$'
          then round((l.metadata->>'provider_cost_ngn')::numeric, 2)
        else null
      end as supplier_cost
    from ledger l
    where l.type = 'debit'
      and lower(l.service) in ('sms_otp','virtual number','virtual us number')
  ),
  number_day as (
    select
      day,
      count(*)::bigint as virtual_number_orders,
      coalesce(round(sum(amount), 2), 0) as virtual_number_sales,
      coalesce(round(sum(supplier_cost) filter (where supplier_cost is not null), 2), 0) as virtual_number_cost,
      coalesce(round(sum(round(amount - supplier_cost, 2))
        filter (where supplier_cost is not null), 2), 0) as virtual_number_profit,
      count(*) filter (where supplier_cost is null)::bigint as virtual_number_unverified
    from number_raw
    group by day
  ),
  number_service_day as (
    select
      day, service_name, country,
      count(*)::bigint as orders,
      coalesce(round(sum(amount), 2), 0) as sales,
      coalesce(round(sum(supplier_cost) filter (where supplier_cost is not null), 2), 0) as supplier_cost,
      coalesce(round(sum(round(amount - supplier_cost, 2))
        filter (where supplier_cost is not null), 2), 0) as profit,
      count(*) filter (where supplier_cost is null)::bigint as unverified_orders
    from number_raw
    group by day, service_name, country
  )
  select
    d.day,
    coalesce(dp.deposit_count, 0),
    coalesce(dp.deposit_gross, 0),
    coalesce(dp.deposit_fee, 0),
    coalesce(dp.paystack_cost, 0),
    coalesce(dp.deposit_profit, 0),
    coalesce(dp.deposit_unverified, 0),
    coalesce(dd.data_orders, 0),
    coalesce(dd.data_sales, 0),
    coalesce(dd.data_supplier_cost, 0),
    coalesce(dd.data_profit, 0),
    coalesce(dd.data_unverified, 0),
    coalesce((
      select jsonb_agg(jsonb_build_object(
        'network', p.network, 'plan', p.plan_name, 'orders', p.orders,
        'sales', p.sales, 'supplier_cost', p.supplier_cost,
        'profit', p.profit, 'unverified_orders', p.unverified_orders
      ) order by p.network, p.plan_name)
      from data_plan_day p where p.day = d.day
    ), '[]'::jsonb),
    coalesce(nd.virtual_number_orders, 0),
    coalesce(nd.virtual_number_sales, 0),
    coalesce(nd.virtual_number_cost, 0),
    coalesce(nd.virtual_number_profit, 0),
    coalesce(nd.virtual_number_unverified, 0),
    coalesce((
      select jsonb_agg(jsonb_build_object(
        'service', n.service_name, 'country', n.country, 'orders', n.orders,
        'sales', n.sales, 'supplier_cost', n.supplier_cost,
        'profit', n.profit, 'unverified_orders', n.unverified_orders
      ) order by n.service_name, n.country)
      from number_service_day n where n.day = d.day
    ), '[]'::jsonb),
    round(
      coalesce(dp.deposit_profit, 0) +
      coalesce(dd.data_profit, 0) +
      coalesce(nd.virtual_number_profit, 0), 2
    )
  from days d
  left join deposit_day dp on dp.day = d.day
  left join data_day dd on dd.day = d.day
  left join number_day nd on nd.day = d.day
  order by d.day desc;
end;
$function$;

REVOKE ALL ON FUNCTION public.sparkle_admin_daily_profit(date, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sparkle_admin_daily_profit(date, date) FROM anon;
REVOKE ALL ON FUNCTION public.sparkle_admin_daily_profit(date, date) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.sparkle_admin_daily_profit(date, date) TO service_role;
