create unique index if not exists resellcodes_order_secrets_supplier_number_uidx
  on private.resellcodes_order_secrets (supplier_order_number)
  where supplier_order_number is not null;
