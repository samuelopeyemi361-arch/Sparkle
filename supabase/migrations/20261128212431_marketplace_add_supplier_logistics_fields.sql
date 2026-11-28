alter table marketplace.products
  add column if not exists supplier_shop_name text,
  add column if not exists minimum_order_quantity integer,
  add column if not exists package_weight_kg numeric(12,3),
  add column if not exists package_length_cm numeric(12,2),
  add column if not exists package_width_cm numeric(12,2),
  add column if not exists package_height_cm numeric(12,2),
  add column if not exists package_weight_source text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'marketplace_products_minimum_order_quantity_check') then
    alter table marketplace.products add constraint marketplace_products_minimum_order_quantity_check
      check (minimum_order_quantity is null or minimum_order_quantity > 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'marketplace_products_package_weight_kg_check') then
    alter table marketplace.products add constraint marketplace_products_package_weight_kg_check
      check (package_weight_kg is null or package_weight_kg >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'marketplace_products_package_length_cm_check') then
    alter table marketplace.products add constraint marketplace_products_package_length_cm_check
      check (package_length_cm is null or package_length_cm >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'marketplace_products_package_width_cm_check') then
    alter table marketplace.products add constraint marketplace_products_package_width_cm_check
      check (package_width_cm is null or package_width_cm >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'marketplace_products_package_height_cm_check') then
    alter table marketplace.products add constraint marketplace_products_package_height_cm_check
      check (package_height_cm is null or package_height_cm >= 0);
  end if;
end $$;