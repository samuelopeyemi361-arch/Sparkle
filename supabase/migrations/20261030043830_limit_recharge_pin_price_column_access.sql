
drop function if exists public.sparkle_get_recharge_pin_prices();

drop policy if exists "Public can read recharge pin prices"
  on public.sparkle_recharge_pin_prices;
drop policy if exists "Public can read recharge pin selling prices"
  on public.sparkle_recharge_pin_prices;

revoke select on table public.sparkle_recharge_pin_prices
  from public, anon, authenticated;

grant select (
  network,
  denomination,
  selling_price_per_pin,
  min_quantity
) on table public.sparkle_recharge_pin_prices
  to anon, authenticated;

create policy "Public can read recharge pin selling prices"
  on public.sparkle_recharge_pin_prices
  for select
  to anon, authenticated
  using (true);
