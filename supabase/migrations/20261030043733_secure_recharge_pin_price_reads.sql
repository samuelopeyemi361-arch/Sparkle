
create or replace function public.sparkle_get_recharge_pin_prices()
returns table (
  network text,
  denomination integer,
  selling_price_per_pin numeric,
  min_quantity integer
)
language sql
stable
security definer
set search_path = pg_catalog, public
as $function$
  select p.network, p.denomination, p.selling_price_per_pin, p.min_quantity
  from public.sparkle_recharge_pin_prices as p
  where p.selling_price_per_pin is not null
  order by p.network, p.denomination;
$function$;

revoke all on function public.sparkle_get_recharge_pin_prices() from public;
grant execute on function public.sparkle_get_recharge_pin_prices() to anon, authenticated;

revoke select on table public.sparkle_recharge_pin_prices from public, anon, authenticated;
drop policy if exists "Public can read recharge pin prices" on public.sparkle_recharge_pin_prices;
