-- Private broadcast records are accessible only through the owner-authenticated Edge Function.
create table if not exists public.sparkle_email_campaigns (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 120),
  subject text not null check (char_length(subject) between 1 and 180),
  preview_text text not null default '',
  body_text text not null check (char_length(body_text) between 1 and 12000),
  status text not null default 'draft' check (status in ('draft','sending','sent','failed')),
  audience_total integer not null default 0 check (audience_total >= 0),
  sent_count integer not null default 0 check (sent_count >= 0),
  failed_count integer not null default 0 check (failed_count >= 0),
  skipped_count integer not null default 0 check (skipped_count >= 0),
  last_error text,
  created_by uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  sent_at timestamptz
);
create table if not exists public.sparkle_email_campaign_recipients (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references public.sparkle_email_campaigns(id) on delete cascade,
  user_id uuid references auth.users(id) on delete set null,
  email_address text not null check (char_length(email_address) <= 254),
  status text not null default 'pending' check (status in ('pending','sent','failed','skipped')),
  provider_email_id text,
  attempt_count integer not null default 0 check (attempt_count >= 0),
  last_error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  unique (campaign_id, user_id)
);
create table if not exists public.sparkle_email_preferences (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email_address text not null check (char_length(email_address) <= 254),
  marketing_opt_out boolean not null default false,
  unsubscribe_token uuid not null default gen_random_uuid() unique,
  unsubscribed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists sparkle_email_campaigns_created_at_idx on public.sparkle_email_campaigns (created_at desc);
create index if not exists sparkle_email_campaign_recipients_campaign_status_idx on public.sparkle_email_campaign_recipients (campaign_id, status, created_at);
create index if not exists sparkle_email_preferences_opt_out_idx on public.sparkle_email_preferences (marketing_opt_out);
alter table public.sparkle_email_campaigns enable row level security;
alter table public.sparkle_email_campaign_recipients enable row level security;
alter table public.sparkle_email_preferences enable row level security;
revoke all on public.sparkle_email_campaigns from anon, authenticated;
revoke all on public.sparkle_email_campaign_recipients from anon, authenticated;
revoke all on public.sparkle_email_preferences from anon, authenticated;
grant all on public.sparkle_email_campaigns to service_role;
grant all on public.sparkle_email_campaign_recipients to service_role;
grant all on public.sparkle_email_preferences to service_role;
