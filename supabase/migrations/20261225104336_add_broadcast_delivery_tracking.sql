alter table public.sparkle_email_campaign_recipients
  add column if not exists delivery_status text not null default 'not_checked',
  add column if not exists provider_message_id text,
  add column if not exists delivery_error text,
  add column if not exists delivery_checked_at timestamptz;

alter table public.sparkle_email_campaign_recipients
  drop constraint if exists sparkle_email_campaign_recipients_delivery_status_check;
alter table public.sparkle_email_campaign_recipients
  add constraint sparkle_email_campaign_recipients_delivery_status_check
  check (delivery_status = any (array[
    'not_checked','sent','delivered','delivery_delayed','bounced','complained','failed','suppressed'
  ]::text[]));

alter table public.sparkle_email_campaigns
  add column if not exists delivery_not_checked_count integer not null default 0,
  add column if not exists delivery_pending_count integer not null default 0,
  add column if not exists delivered_count integer not null default 0,
  add column if not exists delivery_delayed_count integer not null default 0,
  add column if not exists bounced_count integer not null default 0,
  add column if not exists complained_count integer not null default 0,
  add column if not exists suppressed_count integer not null default 0,
  add column if not exists provider_failed_count integer not null default 0,
  add column if not exists delivery_checked_at timestamptz;

create index if not exists sparkle_email_campaign_recipients_delivery_idx
  on public.sparkle_email_campaign_recipients (campaign_id, delivery_status)
  where provider_email_id is not null;

update public.sparkle_email_campaigns c
set delivery_not_checked_count = (
  select count(*)::integer
  from public.sparkle_email_campaign_recipients r
  where r.campaign_id = c.id and r.provider_email_id is not null
)
where exists (
  select 1 from public.sparkle_email_campaign_recipients r
  where r.campaign_id = c.id and r.provider_email_id is not null
);
