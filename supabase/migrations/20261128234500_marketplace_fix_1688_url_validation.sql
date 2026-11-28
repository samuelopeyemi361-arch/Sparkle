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