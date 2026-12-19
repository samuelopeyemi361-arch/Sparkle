
alter table public.sparkle_support_conversations
  alter column ai_enabled set default false;

update public.sparkle_support_conversations
set ai_enabled = false
where ai_enabled is distinct from false;
