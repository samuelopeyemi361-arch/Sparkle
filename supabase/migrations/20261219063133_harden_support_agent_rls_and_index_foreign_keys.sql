
create index if not exists resellcodes_order_secrets_user_id_idx
  on private.resellcodes_order_secrets (user_id);

create index if not exists sparkle_support_agents_added_by_idx
  on public.sparkle_support_agents (added_by);

create index if not exists sparkle_support_messages_sender_id_idx
  on public.sparkle_support_messages (sender_id);

drop policy if exists sparkle_support_agents_owner_manage
  on public.sparkle_support_agents;

create policy sparkle_support_agents_owner_insert
  on public.sparkle_support_agents
  for insert to authenticated
  with check (private.sparkle_support_is_owner());

create policy sparkle_support_agents_owner_update
  on public.sparkle_support_agents
  for update to authenticated
  using (private.sparkle_support_is_owner())
  with check (private.sparkle_support_is_owner());

create policy sparkle_support_agents_owner_delete
  on public.sparkle_support_agents
  for delete to authenticated
  using (private.sparkle_support_is_owner());
