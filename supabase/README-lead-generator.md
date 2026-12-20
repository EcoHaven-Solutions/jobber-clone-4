# Lead generator setup

The lead generator is a Supabase Edge Function and uses the existing `leads` table. It is not part of the local SQLite desktop app.

## Required database changes

Apply `lead-generator.sql` only after the SQL that creates the `leads` and `sms_queue` tables (the Two Lines sync setup). The migration adds duplicate protection, outreach status, the Work-SIM queue fields, and a link from converted leads to customers.

The function also calls a private RPC named `ecohaven_lead_configuration`. This repository currently does not define that RPC. Until the project has an approved private configuration function installed, the function returns a configuration error. Do not create a publicly executable RPC that exposes API keys. Keep provider credentials in Supabase Vault or Edge Function secrets and expose only the required values to the service role. The separate Settings form shown in the CRM should only be used after a compatible secure `configure` action exists. The current function does not implement that action, so it cannot save settings through that form yet.

## Edge Function secrets

Configure `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` through the Supabase function runtime. Depending on the deployment, optional fallback secrets are `PERMITSTACK_API_KEY`, `LEAD_FEED_URL`, `LEAD_CRON_SECRET`, `LEAD_OPERATOR_EMAILS`, `LEAD_EMAIL_GATEWAY`, `LEAD_EMAIL_GATEWAY_KEY`, `LEAD_MAILING_ADDRESS`, and `LEAD_WORK_SMS_READY`.

Permit scans cover Spokane, Spokane Valley, Liberty Lake, Airway Heights, Cheney, Medical Lake, Deer Park and Mead, Washington, and inspect the prior 30 days. The scan makes one request per city per run. An alternate feed must be authorized for the intended use and return JSON shaped like `{ "leads": [{ "id": "stable-id", "kind": "permit|new_build|listing", "title": "...", "address": "...", "url": "https://...", "description": "..." }] }`.

## Deployment order

1. Apply the database migrations in the order described above.
2. Add secrets and the private configuration RPC in the Supabase project.
3. Deploy `lead-generator` and `two-lines-sync` with their intended authentication settings.
4. Confirm the lead scan returns results and duplicates are ignored.
5. Confirm the Two Lines phone bridge is deployed before enabling lead SMS. SMS remains disabled until `LEAD_WORK_SMS_READY=true`.

Email outreach also requires a configured gateway and business mailing address. Verify consent and messaging requirements for the intended recipients before outreach.
