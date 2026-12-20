-- Run after lead-generator is deployed with the daily-outreach action.
-- The function sends one separate introductory email per eligible discovered lead.
select cron.schedule(
  'daily-potential-lead-outreach',
  '0 17 * * *',
  $job$
  select net.http_post(
    url := 'https://tudyqzbmlfkgcdfjdhej.supabase.co/functions/v1/lead-generator',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (
        select decrypted_secret
        from vault.decrypted_secrets
        where name = 'ecohaven_lead_cron'
      )
    ),
    body := jsonb_build_object('action', 'daily-outreach'),
    timeout_milliseconds := 60000
  );
  $job$
);