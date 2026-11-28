alter table marketplace.products
  add column if not exists package_weight_confirmed boolean not null default false,
  add column if not exists package_weight_confirmed_at timestamptz,
  add column if not exists package_weight_confirmation_note text,
  add column if not exists quality_checked boolean not null default false,
  add column if not exists quality_checked_at timestamptz,
  add column if not exists product_quality_notes text,
  add column if not exists supplier_quality_data jsonb not null default '{}'::jsonb;

alter table marketplace.products
  drop constraint if exists marketplace_products_quality_data_object_check;
alter table marketplace.products
  add constraint marketplace_products_quality_data_object_check
  check (jsonb_typeof(supplier_quality_data) = 'object');

alter table marketplace.products
  drop constraint if exists marketplace_products_publication_requirements_check;
alter table marketplace.products
  add constraint marketplace_products_publication_requirements_check
  check (
    status <> 'published'
    or (
      source = '1688'
      and supplier_url is not null
      and supplier_url ~* '^https://([a-z0-9-]+[.])*1688[.]com/offer/[0-9]+[.]html?'
      and package_weight_kg is not null
      and package_weight_kg > 0
      and package_weight_confirmed = true
      and length(trim(coalesce(package_weight_confirmation_note, ''))) >= 8
      and quality_checked = true
      and length(trim(coalesce(product_quality_notes, ''))) >= 12
    )
  );
