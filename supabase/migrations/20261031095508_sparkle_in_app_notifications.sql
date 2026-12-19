
create table if not exists public.sparkle_notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  source_transaction_id uuid references public.wallet_transactions(id) on delete set null,
  event_key text not null,
  title text not null,
  body text not null,
  category text not null default 'account',
  amount numeric,
  is_read boolean not null default false,
  created_at timestamptz not null default now(),
  read_at timestamptz,
  constraint sparkle_notifications_event_unique unique (source_transaction_id, event_key)
);

create index if not exists sparkle_notifications_user_created_idx
  on public.sparkle_notifications (user_id, created_at desc);
create index if not exists sparkle_notifications_user_unread_idx
  on public.sparkle_notifications (user_id, is_read, created_at desc);

alter table public.sparkle_notifications enable row level security;

drop policy if exists "Users can view own Sparkle notifications" on public.sparkle_notifications;
create policy "Users can view own Sparkle notifications"
  on public.sparkle_notifications for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists "Users can mark own Sparkle notifications read" on public.sparkle_notifications;
create policy "Users can mark own Sparkle notifications read"
  on public.sparkle_notifications for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

grant select, update on public.sparkle_notifications to authenticated;

create or replace function public.sparkle_notify_wallet_transaction()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_title text;
  v_body text;
  v_category text;
  v_event_key text;
begin
  if new.status = 'pending' then
    return new;
  end if;

  if tg_op = 'UPDATE' and old.status is not distinct from new.status then
    return new;
  end if;

  v_event_key := coalesce(new.status, 'updated');

  if new.type = 'credit' and new.status = 'successful' then
    v_title := 'Wallet funded';
    v_body := 'Your Sparkle wallet was credited with ₦' || to_char(new.amount, 'FM999,999,990.00') || '.';
    v_category := 'wallet';
  elsif new.type = 'debit' and new.status = 'successful' then
    v_title := 'Purchase successful';
    v_body := coalesce(nullif(new.service, ''), 'Your service') || ' payment of ₦' || to_char(new.amount, 'FM999,999,990.00') || ' was successful.';
    v_category := 'transaction';
  elsif new.type = 'debit' and new.status = 'refunded' then
    v_title := 'Refund processed';
    v_body := '₦' || to_char(new.amount, 'FM999,999,990.00') || ' has been refunded to your Sparkle wallet.';
    v_category := 'wallet';
  elsif new.status = 'failed' then
    v_title := 'Transaction failed';
    v_body := coalesce(nullif(new.service, ''), 'Your transaction') || ' could not be completed. Check your transaction history for details.';
    v_category := 'transaction';
  else
    return new;
  end if;

  insert into public.sparkle_notifications
    (user_id, source_transaction_id, event_key, title, body, category, amount)
  values
    (new.user_id, new.id, v_event_key, v_title, v_body, v_category, new.amount)
  on conflict (source_transaction_id, event_key) do nothing;

  return new;
end;
$$;

drop trigger if exists sparkle_wallet_transaction_notification on public.wallet_transactions;
create trigger sparkle_wallet_transaction_notification
after insert or update of status on public.wallet_transactions
for each row execute function public.sparkle_notify_wallet_transaction();

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'sparkle_notifications'
     ) then
    alter publication supabase_realtime add table public.sparkle_notifications;
  end if;
end $$;
