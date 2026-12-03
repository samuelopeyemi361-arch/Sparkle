-- Allow GSubz catalogue listings to be published without manual approval.
-- Packed weight and carton dimensions remain unset unless confirmed, so checkout
-- can continue to require a valid air or sea shipping measurement.
-- Manual and 1688 products retain their existing quality and packed-weight checks.

alter table marketplace.products
  drop constraint if exists marketplace_products_publication_requirements_check;

alter table marketplace.products
  add constraint marketplace_products_publication_requirements_check
  check (
    status <> 'published'
    or (
      source = 'gsubz'
      and supplier_product_id is not null
    )
    or (
      package_weight_kg is not null
      and package_weight_kg > 0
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
      )
    )
  );
