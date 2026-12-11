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
