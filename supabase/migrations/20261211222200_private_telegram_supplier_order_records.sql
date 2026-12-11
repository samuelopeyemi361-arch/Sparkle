create schema if not exists private;
create table if not exists private.telegram_order_secrets (
  reference text primary key,
  user_id uuid not null,
  supplier_order_number text,
  supplier_status text,
  updated_at timestamptz not null default now()
);
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to service_role;
revoke all on table private.telegram_order_secrets from public, anon, authenticated;
grant select, insert, update, delete on table private.telegram_order_secrets to service_role;
