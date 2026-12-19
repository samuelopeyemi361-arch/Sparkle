REVOKE ALL PRIVILEGES ON TABLE public.supplier_balance_alert_events FROM PUBLIC, anon, authenticated;
GRANT ALL PRIVILEGES ON TABLE public.supplier_balance_alert_events TO service_role;
