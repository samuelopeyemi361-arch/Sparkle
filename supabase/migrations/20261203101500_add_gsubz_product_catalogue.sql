-- GSubz is a product-data source only. TheSparkle places and fulfils customer orders manually.
alter table marketplace.products
  alter column supplier_price_rmb drop not null,
  alter column exchange_rate_ngn_per_rmb drop not null;

alter table marketplace.products
  drop constraint if exists products_source_check,
  add constraint products_source_check check (source = any (array['1688'::text, 'manual'::text, 'gsubz'::text]));

alter table marketplace.products
  add column if not exists supplier_product_id text,
  add column if not exists supplier_price_ngn numeric(14,2),
  add column if not exists source_payload jsonb not null default '{}'::jsonb,
  add column if not exists specifications jsonb not null default '{}'::jsonb,
  add column if not exists price_tiers jsonb not null default '[]'::jsonb,
  add column if not exists gsubz_shipping_data jsonb;

alter table marketplace.products
  add constraint products_supplier_price_ngn_check check (supplier_price_ngn is null or supplier_price_ngn >= 0),
  add constraint products_source_payload_object_check check (jsonb_typeof(source_payload) = 'object'),
  add constraint products_specifications_object_check check (jsonb_typeof(specifications) = 'object'),
  add constraint products_price_tiers_array_check check (jsonb_typeof(price_tiers) = 'array');

create unique index if not exists marketplace_products_gsubz_supplier_id_uidx
  on marketplace.products (supplier_product_id)
  where source = 'gsubz' and supplier_product_id is not null;

alter table marketplace.products
  drop constraint if exists marketplace_products_publication_requirements_check;

alter table marketplace.products
  add constraint marketplace_products_publication_requirements_check check (
    status <> 'published'
    or (
      package_weight_kg is not null and package_weight_kg > 0
      and package_weight_confirmed = true
      and quality_checked = true
      and (
        (
          source = '1688'
          and supplier_url is not null
          and supplier_url ~* '^https://([a-z0-9-]+[.])*1688[.]com/offer/[0-9]+[.]html?'
          and length(trim(coalesce(package_weight_confirmation_note, ''))) >= 8
          and length(trim(coalesce(product_quality_notes, ''))) >= 12
        )
        or source = 'manual'
        or (source = 'gsubz' and supplier_product_id is not null)
      )
    )
  );

create table if not exists marketplace.gsubz_search_cache (
  cache_key text primary key,
  scope text not null check (scope in ('trending','official','market')),
  page integer not null default 1 check (page > 0),
  query_text text,
  response jsonb not null check (jsonb_typeof(response) = 'object'),
  call_id text,
  amount_paid numeric(12,2) not null default 0 check (amount_paid >= 0),
  cached_at timestamptz not null default now()
);

create table if not exists marketplace.gsubz_product_cache (
  product_id text primary key,
  product_data jsonb not null check (jsonb_typeof(product_data) = 'object'),
  call_id text,
  amount_paid numeric(12,2) not null default 0 check (amount_paid >= 0),
  fetched_at timestamptz not null default now()
);

create table if not exists marketplace.gsubz_categories_cache (
  id smallint primary key default 1 check (id = 1),
  response jsonb not null check (jsonb_typeof(response) = 'object'),
  fetched_at timestamptz not null default now()
);

create index if not exists gsubz_search_cache_recent_idx
  on marketplace.gsubz_search_cache (cached_at desc);

alter table marketplace.gsubz_search_cache enable row level security;
alter table marketplace.gsubz_product_cache enable row level security;
alter table marketplace.gsubz_categories_cache enable row level security;

grant select, insert, update, delete on marketplace.gsubz_search_cache to anon, authenticated;
grant select, insert, update, delete on marketplace.gsubz_product_cache to anon, authenticated;
grant select, insert, update, delete on marketplace.gsubz_categories_cache to anon, authenticated;

drop policy if exists "Marketplace admin manages Gsubz search cache" on marketplace.gsubz_search_cache;
create policy "Marketplace admin manages Gsubz search cache"
  on marketplace.gsubz_search_cache for all to anon, authenticated
  using (marketplace_private.is_admin_request())
  with check (marketplace_private.is_admin_request());

drop policy if exists "Marketplace admin manages Gsubz product cache" on marketplace.gsubz_product_cache;
create policy "Marketplace admin manages Gsubz product cache"
  on marketplace.gsubz_product_cache for all to anon, authenticated
  using (marketplace_private.is_admin_request())
  with check (marketplace_private.is_admin_request());

drop policy if exists "Marketplace admin manages Gsubz categories cache" on marketplace.gsubz_categories_cache;
create policy "Marketplace admin manages Gsubz categories cache"
  on marketplace.gsubz_categories_cache for all to anon, authenticated
  using (marketplace_private.is_admin_request())
  with check (marketplace_private.is_admin_request());
