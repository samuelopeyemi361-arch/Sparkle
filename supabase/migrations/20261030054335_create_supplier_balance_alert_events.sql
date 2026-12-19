create table if not exists public.supplier_balance_alert_events (
  id uuid primary key default gen_random_uuid(),
  dedupe_key text not null unique,
  supplier text not null,
  service text not null,
  order_reference text,
  reason text not null,
  admin_email text,
  email_status text not null default 'pending',
  email_error text,
  created_at timestamptz not null default now(),
  notified_at timestamptz
);
create index if not exists supplier_balance_alert_events_created_at_idx
  on public.supplier_balance_alert_events (created_at desc);
alter table public.supplier_balance_alert_events enable row level security;
