
select vault.create_secret('96ca5dc2620990e6cf472b838130b9b8bda339c177a94ea43c1f2ad8cb1403f1','sparkle_number_worker_token','Private token for the scheduled Virtual Number reconciliation worker');
select cron.schedule(
  'sparkle-number-reconciliation',
  '* * * * *',
  $job$
    SELECT net.http_post(
      url := (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'sparkle_social_tracker_project_url')
             || '/functions/v1/sparkle-number-reconciler',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'apikey', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'sparkle_social_tracker_publishable_key'),
        'x-sparkle-number-worker', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'sparkle_number_worker_token')
      ),
      body := jsonb_build_object('action', 'number_reconciliation_worker'),
      timeout_milliseconds := 90000
    );
  $job$
);
