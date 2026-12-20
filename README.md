# EcoHaven CRM

The supported product is the EcoHaven phone app, a mobile-first web app backed by Supabase. It can be installed on a phone as a PWA and also runs in a desktop browser.

## Current application

- Phone app UI: `phone-app/index.html`, `phone-app/app.js`, `phone-app/supabase-api.js`, and `phone-app/style.css`
- App data and auth: Supabase project `tudyqzbmlfkgcdfjdhej`
- Public estimate and customer-facing pages: `quote-page/`
- Scheduled business workflows: Supabase Edge Functions and Cron
- Site-design tools: the `phone-app/design-*.js` modules

## Main workflows

Leads and permit prospects flow into customer records, estimates, jobs, and invoices. Estimates can be converted to jobs. Job schedules and route planning live under Today. The app also tracks payment links, expenses, mileage, employees, reminders, call and text activity, site designs, and reports.

## No-AI operating model

Most recurring work is handled by explicit statuses, schedules, templates, and approval steps. The local lead radar can optionally use an AI service when configured. The no-AI path uses deterministic matching and leaves public-post responses for the owner to review.

## Development

The current UI is a static web app. Edit the `phone-app/` files and use Supabase migrations and Edge Function deployments for backend changes. Avoid adding features to the old Electron renderer.

## Legacy Electron scaffold

The original Electron app and renderer remain in the repository as historical code. They are not the supported CRM product and do not use the live Supabase phone-app workflow.
