alter table public.sparkle_support_conversations
  add column if not exists last_customer_message_at timestamptz,
  add column if not exists last_agent_message_at timestamptz,
  add column if not exists customer_last_read_at timestamptz,
  add column if not exists agent_last_read_at timestamptz;

-- Backfill sender-specific activity markers for existing conversations.
update public.sparkle_support_conversations c
set
  last_customer_message_at = (
    select max(m.created_at)
    from public.sparkle_support_messages m
    where m.conversation_id = c.id and m.sender_type = 'customer'
  ),
  last_agent_message_at = (
    select max(m.created_at)
    from public.sparkle_support_messages m
    where m.conversation_id = c.id and m.sender_type = 'agent'
  );

-- Treat historic messages as already seen so old conversations do not all
-- appear newly unread immediately after this feature is enabled.
update public.sparkle_support_conversations
set
  customer_last_read_at = coalesce(customer_last_read_at, last_agent_message_at),
  agent_last_read_at = coalesce(agent_last_read_at, last_customer_message_at);

create or replace function private.sparkle_support_touch_conversation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  update public.sparkle_support_conversations
     set last_message_at = new.created_at,
         updated_at = now(),
         last_customer_message_at = case
           when new.sender_type = 'customer' then new.created_at
           else last_customer_message_at
         end,
         last_agent_message_at = case
           when new.sender_type = 'agent' then new.created_at
           else last_agent_message_at
         end
   where id = new.conversation_id;
  return new;
end;
$$;
