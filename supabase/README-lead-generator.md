# Lead generator and automation control

The supported CRM is the phone app in `phone-app/`, backed by the EcoHaven Supabase project. Lead generation and scheduled outreach run in the `lead-generator` Supabase Edge Function.

## Permit lead workflow

The daily scan imports Spokane-area permit records with stable discovery keys. The phone app's Potential leads view displays permit-sourced records. The daily outreach job applies the same permit rules, excludes promoted prospects, and sends one separate email per eligible permit lead with a valid email address. It skips leads already contacted through an outreach channel. It does not repeatedly email the same lead.

## Scheduled controls

The phone app's Automations screen reads recent runs from `public.automation_runs` and stores the pause setting in `public.settings` under `scheduled_automations_paused`. Pausing prevents scheduled background operations. Manual CRM actions remain available.

## Security and configuration

Keep service-role and email-provider credentials in Supabase Edge Function secrets or Vault. Never expose them to the phone app. The scheduled functions use server-side credentials. Email delivery requires the configured gateway and valid business mailing address. Commercial messages must include working opt-out handling and the mailing address.

## Source of truth

The phone app and Supabase are the supported product. Older Electron/renderer docs and code are historical references only.
