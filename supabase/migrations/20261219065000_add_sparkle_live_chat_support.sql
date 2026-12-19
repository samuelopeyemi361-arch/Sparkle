create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to authenticated;

create table if not exists public.sparkle_support_agents (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null check (role in ('owner','agent')),
  is_active boolean not null default true,
  added_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists public.sparkle_support_conversations (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references auth.users(id) on delete cascade,
  subject text not null default 'Customer support',
  status text not null default 'open' check (status in ('open','waiting','resolved','closed')),
  assigned_agent_id uuid references public.sparkle_support_agents(user_id) on delete set null,
  ai_enabled boolean not null default true,
  last_message_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.sparkle_support_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.sparkle_support_conversations(id) on delete cascade,
  sender_id uuid references auth.users(id) on delete set null,
  sender_type text not null check (sender_type in ('customer','agent','assistant','system')),
  content text not null check (char_length(content) between 1 and 4000),
  created_at timestamptz not null default now()
);

create index if not exists sparkle_support_conversations_customer_idx
  on public.sparkle_support_conversations(customer_id, updated_at desc);
create index if not exists sparkle_support_conversations_agent_idx
  on public.sparkle_support_conversations(assigned_agent_id, status, updated_at desc);
create index if not exists sparkle_support_messages_conversation_idx
  on public.sparkle_support_messages(conversation_id, created_at);

create or replace function private.sparkle_support_is_owner()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select auth.uid()) = 'ca9af56e-567f-40b7-ab08-17503089a0d2'::uuid, false);
$$;

create or replace function private.sparkle_support_is_agent()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.sparkle_support_agents a
    where a.user_id = (select auth.uid())
      and a.is_active = true
  );
$$;

revoke all on function private.sparkle_support_is_owner() from public, anon;
revoke all on function private.sparkle_support_is_agent() from public, anon;
grant execute on function private.sparkle_support_is_owner() to authenticated;
grant execute on function private.sparkle_support_is_agent() to authenticated;

alter table public.sparkle_support_agents enable row level security;
alter table public.sparkle_support_conversations enable row level security;
alter table public.sparkle_support_messages enable row level security;

drop policy if exists sparkle_support_agents_read_self_or_owner on public.sparkle_support_agents;
create policy sparkle_support_agents_read_self_or_owner
on public.sparkle_support_agents for select to authenticated
using (user_id = (select auth.uid()) or private.sparkle_support_is_owner());

drop policy if exists sparkle_support_agents_owner_manage on public.sparkle_support_agents;
create policy sparkle_support_agents_owner_manage
on public.sparkle_support_agents for all to authenticated
using (private.sparkle_support_is_owner())
with check (private.sparkle_support_is_owner());

drop policy if exists sparkle_support_conversations_read_customer_or_agent on public.sparkle_support_conversations;
create policy sparkle_support_conversations_read_customer_or_agent
on public.sparkle_support_conversations for select to authenticated
using (customer_id = (select auth.uid()) or private.sparkle_support_is_agent());

drop policy if exists sparkle_support_messages_read_customer_or_agent on public.sparkle_support_messages;
create policy sparkle_support_messages_read_customer_or_agent
on public.sparkle_support_messages for select to authenticated
using (
  private.sparkle_support_is_agent()
  or exists (
    select 1
    from public.sparkle_support_conversations c
    where c.id = conversation_id
      and c.customer_id = (select auth.uid())
  )
);

revoke all on public.sparkle_support_agents from anon, authenticated;
revoke all on public.sparkle_support_conversations from anon, authenticated;
revoke all on public.sparkle_support_messages from anon, authenticated;
grant select on public.sparkle_support_agents to authenticated;
grant select on public.sparkle_support_conversations to authenticated;
grant select on public.sparkle_support_messages to authenticated;

insert into public.sparkle_support_agents(user_id, role, is_active, added_by)
values ('ca9af56e-567f-40b7-ab08-17503089a0d2'::uuid, 'owner', true, 'ca9af56e-567f-40b7-ab08-17503089a0d2'::uuid)
on conflict (user_id) do update
set role = 'owner', is_active = true;

create or replace function private.sparkle_support_touch_conversation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  update public.sparkle_support_conversations
     set last_message_at = new.created_at,
         updated_at = now()
   where id = new.conversation_id;
  return new;
end;
$$;

drop trigger if exists sparkle_support_touch_conversation_trigger on public.sparkle_support_messages;
create trigger sparkle_support_touch_conversation_trigger
after insert on public.sparkle_support_messages
for each row execute function private.sparkle_support_touch_conversation();

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = 'sparkle_support_conversations'
    ) then
      alter publication supabase_realtime add table public.sparkle_support_conversations;
    end if;
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = 'sparkle_support_messages'
    ) then
      alter publication supabase_realtime add table public.sparkle_support_messages;
    end if;
  end if;
end $$;