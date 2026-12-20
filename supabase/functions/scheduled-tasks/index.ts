// Supabase Edge Function: scheduled-tasks
//
// Scheduled business operations use deterministic rules, explicit statuses, and human review.
// Lead radar ranks public posts with keyword rules and does not call an AI service.
//
// CHANGE (newest): missed calls / incoming texts still unanswered after 24 hours get ONE reminder email
// (needs add_missed_calls.sql + add_texts.sql; skipped quietly if not set up).
// CHANGE (latest): (1) you get ONE heads-up email after the daily run whenever something new is
// waiting for your OK (estimate follow-ups, automatic card charges). (2) Recurring invoices now
// repeat on the SAME DAY each month (quarterly = every 3 months, yearly = 12 months) instead of
// every 30/91/365 days. Optional: run add_recur_day.sql so the original day is remembered
// (e.g. the 31st) -- it works without it too.
//
// CHANGE: estimate follow-ups (14/28 day) are no longer emailed automatically.
// They are queued in the email_outbox table and wait in the app's Outbox tab
// until you tap Send (or Don't send / Customer accepted / Customer declined).
// Job reminders still go out automatically.
//
// CHANGE: estimate follow-up emails include a "Decline this estimate" link.
//
// CHANGE: automatic card payments. Invoices with auto_charge ON are queued for your OK;
// once approved, the customer is emailed and the saved card is charged on the notice date.
// Needs secret STRIPE_RESTRICTED_KEY (already used by create-payment-link).
// Paste into Supabase Dashboard -> Edge Functions -> scheduled-tasks -> Code -> replace all -> Deploy.
// This one is triggered automatically once a day by a Cron Job (set up separately
// in Database -> Cron Jobs) -- it's not called by the app itself.
// Secrets needed: same as send-notification (GMAIL_USER, GMAIL_APP_PASSWORD).
// IMPORTANT: after deploying, turn OFF "Enforce JWT verification" for this
// function, same as calendar-feed -- the Cron Job can't send a login token.
//
// CHANGES (this version):
//   - Email header tagline is now "High-Efficiency Sprinklers | Low-Maintenance Landscaping".
//   - Estimate follow-up emails now show Subtotal -> Discount (if any) -> Tax -> Total
//     instead of only "Total", and list each line's notes and line total.

import { createClient } from 'jsr:@supabase/supabase-js@2';
import { SMTPClient } from 'https://deno.land/x/denomailer@1.6.0/mod.ts';

const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

// Items queued during this run, used for the heads-up email at the end.
const newlyQueued: { kind: string; name: string; subject: string }[] = [];

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function escapeHtml(str: string) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function currency(n: number) {
  const v = Number(n || 0);
  const text = `$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return v < 0 ? `-${text}` : text;
}
function todayStr() {
  return new Date().toISOString().slice(0, 10);
}
function addDays(dateStr: string, days: number) {
  const d = new Date(`${dateStr}T00:00:00`);
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}
// Same day next month (or +N months), never drifting: if the original day was the 31st,
// short months use their last day and the following month goes back to the 31st.
function addMonths(dateStr: string, months: number, anchorDay?: number) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const day = anchorDay || d;
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), Math.min(day, last))).toISOString().slice(0, 10);
}
function daysAgo(dateIso: string) {
  return (Date.now() - new Date(dateIso).getTime()) / 86400000;
}

function wrapEmail(heading: string, bodyHtml: string) {
  const html = `
    <div style="max-width:580px;margin:0 auto;font-family:Helvetica,Arial,sans-serif;color:#F5F5F0;background:#3A3A38;border-radius:12px;overflow:hidden;border:1px solid #5A5A55;">
      <div style="background:#3E7C98;padding:24px;text-align:center;color:#fff;">
        <div style="font-size:18px;font-weight:700;">EcoHaven Solutions LLC</div>
        <div style="font-size:13px;color:#CFE4EE;">High-Efficiency Sprinklers | Low-Maintenance Landscaping</div>
      </div>
      <div style="padding:24px;">
        <h2 style="margin-top:0;font-weight:700;">${escapeHtml(heading)}</h2>
        ${bodyHtml}
      </div>
      <div style="background:#2E2E2C;padding:14px;text-align:center;font-size:12px;color:#C4C4BC;">
        Call/Text 509-866-6388 &middot; ecohavenpro.com
      </div>
    </div>
  `;
  return html.replace(/\s+/g, ' ').trim();
}

function safeSubject(s: string) {
  return String(s || '')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 70);
}

async function sendMail(to: string, subject: string, html: string) {
  const gmailUser = Deno.env.get('GMAIL_USER');
  const gmailAppPassword = Deno.env.get('GMAIL_APP_PASSWORD');
  if (!gmailUser || !gmailAppPassword) throw new Error('Gmail credentials not configured.');

  const client = new SMTPClient({
    connection: { hostname: 'smtp.gmail.com', port: 465, tls: true, auth: { username: gmailUser, password: gmailAppPassword } },
  });
  await client.send({ from: `EcoHaven Solutions LLC <${gmailUser}>`, to, subject: safeSubject(subject), content: 'HTML email.', html });
  await client.close();
}

// Instead of emailing customers automatically, park the email in the
// email_outbox table. It shows up in the app's Outbox tab and is only sent
// when Justen taps Send there.
async function queueMail(row: { kind: string; to: string; toName?: string; subject: string; html: string; quote_id?: number | null; job_id?: number | null; invoice_id?: number | null }) {
  let dupe = supabase.from('email_outbox').select('id').eq('status', 'pending').eq('kind', row.kind);
  if (row.quote_id) dupe = dupe.eq('quote_id', row.quote_id);
  if (row.job_id) dupe = dupe.eq('job_id', row.job_id);
  if (row.invoice_id) dupe = dupe.eq('invoice_id', row.invoice_id);
  if (!row.quote_id && !row.job_id && !row.invoice_id) dupe = dupe.eq('to_email', row.to);
  const { data: existing } = await dupe.limit(1);
  if (existing && existing.length) return;
  const { error } = await supabase.from('email_outbox').insert({
    kind: row.kind,
    to_email: row.to,
    to_name: row.toName || null,
    subject: row.subject,
    html: row.html,
    quote_id: row.quote_id || null,
    job_id: row.job_id || null,
    invoice_id: row.invoice_id || null,
    status: 'pending',
  });
  if (error) throw new Error('Could not queue email (did you run the email_outbox SQL?): ' + error.message);
  newlyQueued.push({ kind: row.kind, name: row.toName || row.to, subject: row.subject });
}

function formatDateNice(dateStr: string) {
  const d = new Date(`${dateStr}T00:00:00`);
  return d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
}
function formatTimeNice(timeStr: string) {
  const [h, m] = timeStr.split(':').map(Number);
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

function itemsTable(items: any[]) {
  const rows = (items || [])
    .map((i) => {
      const notesHtml = i.notes
        ? `<div style="font-size:12px;color:#A9AC9E;margin-top:2px;">${escapeHtml(i.notes)}</div>`
        : '';
      const lineTotal = Number(i.quantity || 0) * Number(i.unit_price || 0);
      return `<tr><td style="padding:6px;">${escapeHtml(i.description)}${notesHtml}</td><td style="padding:6px;text-align:center;vertical-align:top;">${i.quantity}</td><td style="padding:6px;text-align:right;vertical-align:top;">${currency(i.unit_price)}</td><td style="padding:6px;text-align:right;vertical-align:top;">${currency(lineTotal)}</td></tr>`;
    })
    .join('');
  return `<table style="width:100%;border-collapse:collapse;font-size:14px;"><thead><tr style="background:#5FBF3E;"><th style="padding:6px;text-align:left;color:#fff;font-weight:700;">Item</th><th style="padding:6px;color:#fff;font-weight:700;">Qty</th><th style="padding:6px;text-align:right;color:#fff;font-weight:700;">Price</th><th style="padding:6px;text-align:right;color:#fff;font-weight:700;">Total</th></tr></thead><tbody>${rows}</tbody></table>`;
}

// Subtotal -> Discount -> Tax -> Total block shown under the line items.
function totalsBlock(subtotal: number, discount: number, taxRate: number, tax: number, total: number) {
  const rate = Number(taxRate || 0);
  const rateText = `${parseFloat(rate.toFixed(3))}%`;
  return `<table style="width:100%;border-collapse:collapse;margin-top:12px;font-size:15px;"><tbody>` +
    `<tr><td style="padding:4px 6px;text-align:right;color:#C4C4BC;">Subtotal:</td><td style="padding:4px 6px;text-align:right;width:110px;">${currency(subtotal)}</td></tr>` +
    (discount > 0 ? `<tr><td style="padding:4px 6px;text-align:right;color:#C4C4BC;">Discount:</td><td style="padding:4px 6px;text-align:right;width:110px;">${currency(-discount)}</td></tr>` : '') +
    `<tr><td style="padding:4px 6px;text-align:right;color:#C4C4BC;">Tax (${rateText}):</td><td style="padding:4px 6px;text-align:right;width:110px;">${currency(tax)}</td></tr>` +
    `<tr><td style="padding:8px 6px 4px;text-align:right;border-top:1px solid #5A5A55;font-size:17px;"><strong>Total:</strong></td><td style="padding:8px 6px 4px;text-align:right;width:110px;border-top:1px solid #5A5A55;font-size:17px;"><strong>${currency(total)}</strong></td></tr>` +
    `</tbody></table>`;
}

let sentCount = 0;
const errors: string[] = [];

async function automationPaused() {
  const { data, error } = await supabase.from('settings').select('value').eq('key', 'scheduled_automations_paused').maybeSingle();
  if (error) {
    errors.push('Could not read scheduled automation pause setting');
    return true;
  }
  return String(data?.value || 'false') === 'true';
}

async function recordAutomationRun(automationKey: string, status: string, summary: Record<string, unknown> = {}, errorText: string | null = null) {
  try {
    const now = new Date().toISOString();
    const { error } = await supabase.from('automation_runs').insert({
      automation_key: automationKey, status, started_at: now, finished_at: now, summary, error: errorText,
    });
    if (error) console.error('Automation run log write failed:', error.code);
  } catch (_error) {
    console.error('Automation run log write failed');
  }
}

async function runJobReminders() {
  const tomorrow = addDays(todayStr(), 1);
  const { data: jobs } = await supabase.from('jobs').select('*, customers(name, email, phone)').eq('scheduled_date', tomorrow).eq('reminder_sent', 0).neq('status', 'cancelled');

  for (const job of jobs || []) {
    const customer = job.customers;
    if (!customer?.email) continue;
    try {
      const bodyHtml = `<p>Hi ${escapeHtml(customer.name)}, reminder that we have you scheduled for:</p><p style="font-weight:600;">${escapeHtml(job.title)}</p><p>${formatDateNice(job.scheduled_date)}${job.scheduled_time ? ` at ${formatTimeNice(job.scheduled_time)}` : ''}</p>`;
      await sendMail(customer.email, `Reminder: ${job.title}`, wrapEmail('See you soon!', bodyHtml));
      await supabase.from('jobs').update({ reminder_sent: 1 }).eq('id', job.id);
      sentCount++;
    } catch (err) {
      errors.push(`Job reminder ${job.id}: ${err.message}`);
    }
  }
}

async function runEstimateFollowups() {
  const { data: quotes } = await supabase
    .from('quotes')
    .select('*, customers(name, email)')
    .not('sent_at', 'is', null)
    .not('status', 'in', '("approved","declined")');

  for (const quote of quotes || []) {
    if (quote.followup_2_sent) continue;
    const stage = quote.followup_1_sent ? 2 : 1;
    const thresholdDays = stage === 1 ? 14 : 28;
    if (daysAgo(quote.sent_at) < thresholdDays) continue;

    const customer = quote.customers;
    if (!customer?.email) continue;
    try {
      const { data: items } = await supabase.from('quote_items').select('*').eq('quote_id', quote.id);
      // Discounts are saved as line items with a NEGATIVE price: Subtotal is
      // the positive items only, the discount gets its own row, and tax is
      // charged on (subtotal - discount).
      const lineAmounts = (items || []).map((i: any) => i.quantity * i.unit_price);
      const subtotal = lineAmounts.filter((a: number) => a > 0).reduce((s: number, a: number) => s + a, 0);
      const discount = -lineAmounts.filter((a: number) => a < 0).reduce((s: number, a: number) => s + a, 0);
      const net = subtotal - discount;
      const tax = net * ((quote.tax_rate || 0) / 100);
      const total = net + tax;
      const heading = stage === 2 ? 'Still interested?' : 'Just checking in';
      const intro = stage === 2
        ? `Hi ${escapeHtml(customer.name)}, following up one more time on the estimate below.`
        : `Hi ${escapeHtml(customer.name)}, just a friendly follow-up on the estimate we sent a couple weeks ago.`;
      const declineHtml = quote.public_token
        ? `<div style="text-align:center;margin-top:18px;"><a href="https://ecohaven-solutions.github.io/jobber-clone-4/quote-page/decline.html?token=${quote.public_token}" style="font-size:13px;color:#A9AC9E;text-decoration:underline;">Not interested? Decline this estimate</a></div>`
        : '';
      const bodyHtml = `<p>${intro}</p>${itemsTable(items || [])}${totalsBlock(subtotal, discount, quote.tax_rate || 0, tax, total)}${declineHtml}`;
      await queueMail({ kind: stage === 2 ? 'followup2' : 'followup1', to: customer.email, toName: customer.name, subject: stage === 2 ? `Final follow-up: ${quote.title}` : `Following up: ${quote.title}`, html: wrapEmail(heading, bodyHtml), quote_id: quote.id });
      await supabase.from('quotes').update(stage === 1 ? { followup_1_sent: 1 } : { followup_2_sent: 1 }).eq('id', quote.id);
      sentCount++;
    } catch (err) {
      errors.push(`Estimate followup ${quote.id}: ${err.message}`);
    }
  }
}

async function runRecurringInvoices() {
  const today = todayStr();
  const { data: dueInvoices } = await supabase
    .from('invoices')
    .select('*')
    .neq('recurring_interval', 'none')
    .lte('next_invoice_date', today);

  for (const inv of dueInvoices || []) {
    try {
      const { data: items } = await supabase.from('invoice_items').select('*').eq('invoice_id', inv.id);
      const existing = await supabase.from('invoices').select('number').not('number', 'is', null);
      const taken = new Set((existing.data || []).map((r: any) => r.number));
      let number: string;
      do { number = String(Math.floor(1000 + Math.random() * 9000)); } while (taken.has(number));

      const { data: newInv } = await supabase
        .from('invoices')
        .insert({
          customer_id: inv.customer_id,
          job_id: inv.job_id,
          title: inv.title,
          status: 'unpaid',
          tax_rate: inv.tax_rate,
          notes: inv.notes,
          auto_charge: !!inv.auto_charge,
          number,
        })
        .select()
        .single();

      if (items?.length) {
        await supabase.from('invoice_items').insert(
          items.map((i: any, idx: number) => ({ invoice_id: newInv.id, description: i.description, quantity: i.quantity, unit_price: i.unit_price, sort_order: idx, notes: i.notes }))
        );
      }

      const anchor = Number(inv.recur_day) || Number(String(inv.next_invoice_date).slice(8, 10));
      let next = inv.next_invoice_date;
      if (inv.recurring_interval === 'monthly') next = addMonths(next, 1, anchor);
      else if (inv.recurring_interval === 'quarterly') next = addMonths(next, 3, anchor);
      else if (inv.recurring_interval === 'yearly') next = addMonths(next, 12, anchor);
      await supabase.from('invoices').update({ next_invoice_date: next }).eq('id', inv.id);
      // Remember the original day (ignored quietly if add_recur_day.sql was not run).
      if (!inv.recur_day) await supabase.from('invoices').update({ recur_day: anchor }).eq('id', inv.id);
      sentCount++;
    } catch (err) {
      errors.push(`Recurring invoice ${inv.id}: ${err.message}`);
    }
  }
}

// ===================== 24-hour reminder: unanswered calls / texts =====================
// Anything still sitting in the app's "Missed calls & texts" list after 24 hours gets ONE reminder email.
async function runUnansweredReminder() {
  const cutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const { data: rows, error } = await supabase
    .from('missed_calls')
    .select('*')
    .eq('status', 'new')
    .is('reminded_at', null)
    .lt('created_at', cutoff)
    .order('created_at');
  if (error || !rows || !rows.length) return; // table/columns not set up yet: skip quietly
  const items = rows
    .map((r: any) => {
      const hrs = Math.round((Date.now() - new Date(r.created_at).getTime()) / 3600000);
      const what = r.kind === 'text' ? 'Text' : 'Missed call';
      const preview = r.body ? `: &ldquo;${escapeHtml(String(r.body).slice(0, 140))}&rdquo;` : '';
      return `<li style="margin:6px 0;"><strong>${what}</strong> from ${escapeHtml(r.name || r.phone)} (${escapeHtml(r.phone)}), ${hrs} hours ago${preview}</li>`;
    })
    .join('');
  const body =
    `<p>${rows.length} call${rows.length === 1 ? '' : 's'}/text${rows.length === 1 ? '' : 's'} still ${rows.length === 1 ? 'hasn&rsquo;t' : 'haven&rsquo;t'} been answered after 24 hours:</p>` +
    `<ul style="padding-left:18px;">${items}</ul>` +
    `<div style="text-align:center;margin:20px 0;"><a href="https://ecohaven-solutions.github.io/jobber-clone-4/phone-app/" style="background:#3E7C98;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:700;">Open the app</a></div>`;
  await notifyOwner(`EcoHaven: ${rows.length} unanswered call/text${rows.length === 1 ? '' : 's'}`, body);
  await supabase.from('missed_calls').update({ reminded_at: new Date().toISOString() }).in('id', rows.map((r: any) => r.id));
}

// ===================== Heads-up email =====================
// One email to you (the Gmail account the app sends from) when something new is waiting for your OK.
async function sendApprovalDigest() {
  if (!newlyQueued.length) return;
  const labels: Record<string, string> = { followup1: 'Estimate follow-up', followup2: 'Final estimate follow-up', autocharge: 'Automatic card charge' };
  const { count } = await supabase.from('email_outbox').select('id', { count: 'exact', head: true }).eq('status', 'pending');
  const items = newlyQueued
    .map((n) => `<li style="margin:4px 0;"><strong>${escapeHtml(labels[n.kind] || n.kind)}</strong>: ${escapeHtml(n.subject)}</li>`)
    .join('');
  const body =
    `<p>${newlyQueued.length} new item${newlyQueued.length === 1 ? ' is' : 's are'} waiting for your OK. Nothing goes to a customer until you approve it.</p>` +
    `<ul style="padding-left:18px;">${items}</ul>` +
    `<p style="color:#C4C4BC;">${count || newlyQueued.length} total waiting.</p>` +
    `<div style="text-align:center;margin:20px 0;"><a href="https://ecohaven-solutions.github.io/jobber-clone-4/phone-app/" style="background:#3E7C98;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:700;">Open the app</a></div>`;
  await notifyOwner(`EcoHaven: ${newlyQueued.length} waiting for your OK`, body);
}

// ===================== Automatic card payments =====================
// Keep in sync with AUTOCHARGE_NOTICE_DAYS in send-notifications.
const AUTOCHARGE_NOTICE_DAYS = 3;

async function stripePost(path: string, params: Record<string, string>, idempotencyKey?: string) {
  const key = Deno.env.get('STRIPE_RESTRICTED_KEY');
  if (!key) throw new Error('STRIPE_RESTRICTED_KEY is not set in the function secrets.');
  const headers: Record<string, string> = { Authorization: `Basic ${btoa(`${key}:`)}`, 'Content-Type': 'application/x-www-form-urlencoded' };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const response = await fetch(`https://api.stripe.com/v1/${path}`, { method: 'POST', headers, body: new URLSearchParams(params).toString() });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || 'Stripe request failed');
  return data;
}

// Discounts are line items with a NEGATIVE price, so a plain sum is already
// "subtotal minus discount"; tax is charged on that.
function invoiceTotal(items: any[], taxRate: number) {
  const net = (items || []).reduce((s: number, i: any) => s + i.quantity * i.unit_price, 0);
  const total = net * (1 + (taxRate || 0) / 100);
  return { total, cents: Math.round(total * 100) };
}

async function notifyOwner(subject: string, bodyHtml: string) {
  const gmailUser = Deno.env.get('GMAIL_USER');
  if (!gmailUser) return;
  try {
    await sendMail(gmailUser, subject, wrapEmail(subject, bodyHtml));
  } catch (_e) {
    // ignore
  }
}

function cardLabel(c: any) {
  const brand = c?.card_brand ? c.card_brand.charAt(0).toUpperCase() + c.card_brand.slice(1) : 'card';
  return `${brand} ending ${c?.card_last4 || '????'}`;
}

// Charges the saved card for invoices whose notice date has arrived.
async function runDueCharges() {
  const today = todayStr();
  const { data: due } = await supabase
    .from('invoices')
    .select('*, customers(name, email, stripe_customer_id, stripe_payment_method_id, card_brand, card_last4)')
    .eq('auto_charge', true)
    .eq('status', 'unpaid')
    .not('charge_on', 'is', null)
    .lte('charge_on', today);

  for (const inv of due || []) {
    const customer = inv.customers;
    try {
      const { data: items } = await supabase.from('invoice_items').select('*').eq('invoice_id', inv.id);
      const { total, cents } = invoiceTotal(items || [], inv.tax_rate || 0);

      if (!customer?.stripe_customer_id || !customer?.stripe_payment_method_id) {
        await supabase.from('invoices').update({ charge_on: null, charge_amount_cents: null, charge_error: 'No saved card on file.' }).eq('id', inv.id);
        continue;
      }
      // The amount the customer was told about must be the amount charged.
      if (cents !== Number(inv.charge_amount_cents)) {
        await supabase
          .from('invoices')
          .update({ charge_on: null, charge_amount_cents: null, charge_error: 'The invoice amount changed after the customer was notified, so it needs your OK again.' })
          .eq('id', inv.id);
        continue;
      }
      if (cents < 50) {
        await supabase.from('invoices').update({ charge_on: null, charge_amount_cents: null, charge_error: 'Total is under $0.50, which cards cannot be charged.' }).eq('id', inv.id);
        continue;
      }

      let pi: any;
      try {
        const params: Record<string, string> = {
          amount: String(cents),
          currency: 'usd',
          customer: customer.stripe_customer_id,
          payment_method: customer.stripe_payment_method_id,
          'payment_method_types[0]': 'card',
          off_session: 'true',
          confirm: 'true',
          description: `Invoice I-${inv.number}: ${inv.title}`,
          'metadata[invoice_id]': String(inv.id),
          'metadata[customer_id]': String(inv.customer_id),
        };
        if (customer.email) params.receipt_email = customer.email;
        // Same invoice + date + amount can never be charged twice.
        pi = await stripePost('payment_intents', params, `invoice-${inv.id}-${inv.charge_on}-${cents}`);
      } catch (chargeErr) {
        const reason = chargeErr && chargeErr.message ? chargeErr.message : String(chargeErr);
        await supabase.from('invoices').update({ auto_charge: false, charge_on: null, charge_amount_cents: null, charge_error: reason }).eq('id', inv.id);
        await notifyOwner(
          `Card charge FAILED - invoice ${inv.number}`,
          `<p>The automatic charge of ${currency(total)} to ${escapeHtml(customer.name)}'s ${escapeHtml(cardLabel(customer))} did not go through.</p><p><strong>Reason:</strong> ${escapeHtml(reason)}</p><p>Automatic charging is now OFF for this invoice. Open it in the app and tap Email to customer (or Create payment link) so they can pay another way.</p>`
        );
        errors.push(`Auto-charge failed for invoice ${inv.id}: ${reason}`);
        continue;
      }

      if (pi.status === 'succeeded') {
        const { data: updated } = await supabase
          .from('invoices')
          .update({ status: 'paid', charge_on: null, charge_amount_cents: null, charge_error: null, stripe_note: null })
          .eq('id', inv.id)
          .neq('status', 'paid')
          .select('id');
        if (updated && updated.length) {
          await notifyOwner(`Paid: invoice ${inv.number} - ${currency(total)}`, `<p>${escapeHtml(customer.name)}'s ${escapeHtml(cardLabel(customer))} was charged ${currency(total)}. Invoice I-${escapeHtml(inv.number)} is now marked Paid.</p>`);
          if (customer.email) {
            try {
              await sendMail(
                customer.email,
                `Payment received - Invoice ${inv.number}`,
                wrapEmail('Payment received - thank you!', `<p>Hi ${escapeHtml(customer.name)}, we charged ${currency(total)} to your ${escapeHtml(cardLabel(customer))} for invoice I-${escapeHtml(inv.number)}: ${escapeHtml(inv.title)}.</p><p style="font-size:13px;color:#C4C4BC;">Thank you! Questions? Call/text 509-866-6388.</p>`)
              );
            } catch (_e) {
              // receipt email is optional
            }
          }
        }
        sentCount++;
      } else {
        await supabase.from('invoices').update({ auto_charge: false, charge_on: null, charge_amount_cents: null, charge_error: `Stripe status: ${pi.status}` }).eq('id', inv.id);
        await notifyOwner(`Card charge needs attention - invoice ${inv.number}`, `<p>Stripe returned status "${escapeHtml(pi.status)}" for ${escapeHtml(customer.name)}'s charge of ${currency(total)}. Automatic charging is OFF for this invoice - check Stripe.</p>`);
      }
    } catch (err) {
      errors.push(`Auto-charge ${inv.id}: ${err.message}`);
    }
  }
}

// Finds invoices set to auto-charge that nobody has approved yet and puts
// them in the app's Reminders -> "Emails waiting for your OK" list.
const queueDebug: any = { found: 0, queuedNow: 0, notes: [] as string[] };
async function runAutoChargeQueue() {
  const { data: invs, error: queueErr } = await supabase
    .from('invoices')
    .select('*, customers(name, email, stripe_payment_method_id, card_brand, card_last4)')
    .eq('auto_charge', true)
    .eq('status', 'unpaid')
    .is('charge_on', null);
  if (queueErr) errors.push('Auto-charge lookup failed: ' + queueErr.message);
  queueDebug.found = (invs || []).length;

  const setError = async (inv: any, message: string) => {
    queueDebug.notes.push(`invoice ${inv.number}: ${message}`);
    if (inv.charge_error !== message) await supabase.from('invoices').update({ charge_error: message }).eq('id', inv.id);
  };

  for (const inv of invs || []) {
    const customer = inv.customers;
    try {
      if (!customer?.stripe_payment_method_id) {
        await setError(inv, 'No saved card yet - open the customer and send a card setup link.');
        continue;
      }
      if (!customer.email) {
        await setError(inv, 'This customer has no email on file for the charge notice.');
        continue;
      }
      const { data: items } = await supabase.from('invoice_items').select('*').eq('invoice_id', inv.id);
      const { total, cents } = invoiceTotal(items || [], inv.tax_rate || 0);
      if (cents < 50) {
        await setError(inv, 'Total is under $0.50, which cards cannot be charged.');
        continue;
      }
      const chargeDate = formatDateNice(addDays(todayStr(), AUTOCHARGE_NOTICE_DAYS));
      const html = `<p>Invoice I-${escapeHtml(inv.number)} (${escapeHtml(inv.title)}) for ${escapeHtml(customer.name)}: <strong>${currency(total)}</strong>.</p>` +
        `<p>If you approve, ${escapeHtml(customer.name)} is emailed this invoice and their ${escapeHtml(cardLabel(customer))} is charged automatically on about ${chargeDate}.</p>` +
        `<p>The exact amount is recalculated when you approve, so edit the invoice first if this month needs changes (tap Open invoice).</p>`;
      const before = newlyQueued.length;
      await queueMail({
        kind: 'autocharge',
        to: customer.email,
        toName: customer.name,
        subject: `Charge ${currency(total)} to ${customer.name}`,
        html,
        invoice_id: inv.id,
      });
      if (newlyQueued.length > before) queueDebug.queuedNow++;
      else queueDebug.notes.push(`invoice ${inv.number}: already has a pending approval request`);
      if (inv.charge_error) await supabase.from('invoices').update({ charge_error: null }).eq('id', inv.id);
    } catch (err) {
      errors.push(`Auto-charge queue ${inv.id}: ${err.message}`);
    }
  }
}

// ===================== LEAD RADAR + SEASONAL REMINDERS =====================
// (1) Lead radar: looks at public local posts (Reddit, plus any Google Alerts feeds you add) for people
//     asking for sprinkler / irrigation / xeriscape / landscaping help in the Spokane area, and saves the
//     likely ones to the radar_posts table (run add_radar.sql once). They show up on the app's Today screen.
//     It NEVER posts or messages anyone for you.
// (2) Seasonal reminders: past customers get a "Full Season Sprinkler Plan" email in March-April, a
//     "Full Exterior Maintenance Plan" email in April-May, and a backflow-test reminder 30 days before the
//     due date. Each one waits in the app's Reminders -> "Emails waiting for your OK" until YOU approve it.

// RADAR-PURE-START
const SERVICE_WORDS = ['sprinkler', 'irrigation', 'backflow', 'blowout', 'blow out', 'winteriz', 'xeriscap', 'drip line', 'drip system', 'landscap', 'lawn care', 'lawn service', 'yard work', 'yard cleanup', 'yard clean up', 'mulch', 'sod ', 'turf', 'retaining wall', 'sprinkler head', 'rain bird', 'hunter irrigation'];
const INTENT_PHRASES = ['looking for', 'recommend', 'anyone know', 'anybody know', 'who do you', 'who should', 'who can', 'need a ', 'need someone', 'need to hire', 'can anyone', 'can somebody', 'suggest', 'reliable', 'quote', 'estimate', 'how much', 'price', 'hire', 'contractor', 'does anyone', 'any good', 'good company', 'trustworthy', 'help with', 'who does'];
const NOT_A_LEAD = ['we are hiring', "we're hiring", 'now hiring', 'job opening', 'for sale', 'free to a good home', 'my company', 'our company offers', 'we offer', 'giveaway', 'sign up for'];
const AREA_WORDS = ['spokane', 'liberty lake', 'cheney', 'mead', 'colbert', 'airway heights', 'south hill', 'north spokane', 'valley', 'medical lake', 'deer park', 'nine mile', 'otis orchards', 'greenacres', 'millwood'];

function scorePost(title: string, body: string, needArea: boolean) {
  const text = `${title} ${body}`.toLowerCase();
  if (NOT_A_LEAD.some((w) => text.includes(w))) return { score: 0, why: 'looks like an ad or job post' };
  const svc = SERVICE_WORDS.filter((w) => text.includes(w));
  const intent = INTENT_PHRASES.filter((w) => text.includes(w));
  const area = AREA_WORDS.some((w) => text.includes(w));
  if (!svc.length || !intent.length) return { score: 0, why: 'no clear request' };
  if (needArea && !area) return { score: 0, why: 'not clearly local' };
  const score = Math.min(10, svc.length * 2 + intent.length * 2 + (area ? 1 : 0));
  return { score, why: `mentions ${svc.slice(0, 3).map((s) => s.trim()).join(', ')}; asks with "${intent[0].trim()}"` };
}
function inWindow(md: string, from: string, to: string) {
  return md >= from && md <= to;
}
function daysBetween(a: string, b: string) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}
function unwrapGoogleUrl(u: string) {
  try {
    const m = u.match(/[?&]url=([^&]+)/);
    return m ? decodeURIComponent(m[1]) : u;
  } catch (_e) {
    return u;
  }
}
function stripTags(s: string) {
  return String(s || '').replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
}
// RADAR-PURE-END

const REDDIT_SUBS = ['Spokane', 'SpokaneValley', 'InlandNorthwest'];
const REDDIT_QUERY = 'sprinkler OR irrigation OR backflow OR blowout OR xeriscape OR landscaper OR "lawn care" OR "yard work"';
const RADAR_UA = 'web:ecohaven-fieldbase:1.0 (local lead finder for a small business)';
const radarDebug: any = { checked: 0, candidates: 0, added: 0, sources: [] as string[], aiUsed: 0 };

async function runLeadRadar() {
  const found: { source: string; url: string; title: string; snippet: string; posted_at: string | null; needArea: boolean }[] = [];
  const cutoff = Date.now() - 21 * 86400000;

  async function reddit(label: string, url: string, needArea: boolean) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': RADAR_UA, Accept: 'application/json' } });
      radarDebug.sources.push(`${label}: HTTP ${res.status}`);
      if (!res.ok) return;
      const j = await res.json();
      for (const c of (j.data && j.data.children) || []) {
        const d = c.data || {};
        if (!d.permalink || !d.title) continue;
        const ms = Number(d.created_utc || 0) * 1000;
        if (ms && ms < cutoff) continue;
        found.push({ source: `Reddit r/${d.subreddit || ''}`, url: `https://www.reddit.com${d.permalink}`, title: String(d.title), snippet: String(d.selftext || '').slice(0, 1500), posted_at: ms ? new Date(ms).toISOString() : null, needArea });
      }
    } catch (e) {
      radarDebug.sources.push(`${label}: failed (${e && e.message ? e.message : e})`);
    }
  }
  for (const sub of REDDIT_SUBS) {
    await reddit(`r/${sub}`, `https://www.reddit.com/r/${sub}/search.json?q=${encodeURIComponent(REDDIT_QUERY)}&restrict_sr=1&sort=new&t=month&limit=25`, false);
  }
  await reddit('reddit all (Spokane)', `https://www.reddit.com/search.json?q=${encodeURIComponent('spokane (sprinkler OR irrigation OR backflow OR xeriscape OR landscaper)')}&sort=new&t=month&limit=25`, true);

  // Optional Google Alerts feeds: add a settings row  key = radar_rss_urls , value = one feed URL per line.
  try {
    const { data: row } = await supabase.from('settings').select('value').eq('key', 'radar_rss_urls').maybeSingle();
    const feeds = String((row && row.value) || '').split(/[\n,]+/).map((s) => s.trim()).filter((s) => /^https?:\/\//.test(s));
    for (const f of feeds) {
      try {
        const res = await fetch(f, { headers: { 'User-Agent': RADAR_UA } });
        radarDebug.sources.push(`feed ${f.slice(0, 40)}...: HTTP ${res.status}`);
        if (!res.ok) continue;
        const xml = await res.text();
        const entries = xml.match(/<entry[\s\S]*?<\/entry>|<item[\s\S]*?<\/item>/g) || [];
        for (const en of entries) {
          const title = stripTags((en.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1] || '');
          const link = (en.match(/<link[^>]*href="([^"]+)"/) || en.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '';
          const content = stripTags((en.match(/<content[^>]*>([\s\S]*?)<\/content>/) || en.match(/<description>([\s\S]*?)<\/description>/) || [])[1] || '');
          const when = (en.match(/<(?:published|updated|pubDate)>([\s\S]*?)<\/(?:published|updated|pubDate)>/) || [])[1];
          const ms = when ? Date.parse(when) : 0;
          if (!title || !link || (ms && ms < cutoff)) continue;
          found.push({ source: 'Google Alert', url: unwrapGoogleUrl(link), title, snippet: content.slice(0, 1500), posted_at: ms ? new Date(ms).toISOString() : null, needArea: true });
        }
      } catch (e) {
        radarDebug.sources.push(`feed failed (${e && e.message ? e.message : e})`);
      }
    }
  } catch (_e) { /* settings table optional */ }

  radarDebug.checked = found.length;
  const seen = new Set<string>();
  const candidates = found.filter((p) => { if (seen.has(p.url)) return false; seen.add(p.url); return true; })
    .map((p) => ({ ...p, ...scorePost(p.title, p.snippet, p.needArea) }))
    .filter((p) => p.score >= 4);
  radarDebug.candidates = candidates.length;
  if (!candidates.length) return;

  const { data: existing, error: exErr } = await supabase.from('radar_posts').select('url').in('url', candidates.map((c) => c.url));
  if (exErr) { errors.push('Lead radar (did you run add_radar.sql?): ' + exErr.message); return; }
  const have = new Set((existing || []).map((r: any) => r.url));
  const fresh = candidates.filter((c) => !have.has(c.url)).sort((a, b) => b.score - a.score).slice(0, 15);

  const toSave: any[] = [];
  for (const p of fresh) {
    let reply: string | null = null;
    let why = p.why;
    toSave.push({ source: p.source, url: p.url, title: p.title.slice(0, 300), snippet: p.snippet.slice(0, 600), posted_at: p.posted_at, score: p.score, why, draft_reply: null, status: 'new' });
  }
  if (!toSave.length) return;
  const { error: insErr } = await supabase.from('radar_posts').insert(toSave);
  if (insErr) { errors.push('Lead radar save failed: ' + insErr.message); return; }
  radarDebug.added = toSave.length;
  const listHtml = toSave.map((p) => `<li style="margin-bottom:8px;"><a href="${escapeHtml(p.url)}" style="color:#7FC4E8;">${escapeHtml(p.title)}</a><br><span style="font-size:12px;color:#C4C4BC;">${escapeHtml(p.source)}</span></li>`).join('');
  await notifyOwner(`EcoHaven: ${toSave.length} possible lead${toSave.length === 1 ? '' : 's'} nearby`, `<p>These local posts look like people asking for help with what you do:</p><ul style="padding-left:18px;">${listHtml}</ul><p>Open the app's Today screen to add one as a lead or copy a reply. Nothing has been posted or sent for you.</p>`);
}

const FORM_URL = 'https://ecohaven-solutions.github.io/jobber-clone-4/quote-page/';
const PLAN_REMINDERS = [
  {
    kind: 'plan-sprinkler', from: '03-01', to: '04-15',
    subject: 'Spring is coming - keep your sprinklers worry-free this season',
    heading: 'Full Season Sprinkler Plan',
    body: (first: string) => `<p>Hi ${first},</p><p>Spring in Spokane arrives fast, and the first warm weeks are when most sprinkler problems show up: broken heads, leaks, and zones that won't run.</p><p>Our <strong>Full Season Sprinkler Plan</strong> takes that off your plate. We take care of your spring start-up and keep your system running right through the season, so you aren't chasing problems in July.</p>`,
  },
  {
    kind: 'plan-exterior', from: '04-01', to: '05-15',
    subject: 'Let us handle your yard this season',
    heading: 'Full Exterior Maintenance Plan',
    body: (first: string) => `<p>Hi ${first},</p><p>Want your yard and exterior looking sharp all season without having to schedule every visit?</p><p>Our <strong>Full Exterior Maintenance Plan</strong> keeps everything looked after on a regular schedule, so it just gets done.</p>`,
  },
];

async function runSeasonalReminders() {
  const today = todayStr();
  const md = today.slice(5);
  const { data: custs, error } = await supabase.from('customers').select('id, name, email, exclude_from_mass_comms, backflow_due_date');
  if (error || !custs) return;
  const mailable = custs.filter((c: any) => c.email && !Number(c.exclude_from_mass_comms || 0));
  const sinceIso = new Date(Date.now() - 400 * 86400000).toISOString();
  const { data: past } = await supabase.from('email_outbox').select('kind, to_email, subject, created_at').in('kind', ['plan-sprinkler', 'plan-exterior', 'backflow-reminder']).gte('created_at', sinceIso);
  const done = new Set((past || []).map((r: any) => `${r.kind}|${String(r.to_email).toLowerCase()}|${r.kind === 'backflow-reminder' ? r.subject : String(r.created_at).slice(0, 4)}`));
  const first = (n: string) => escapeHtml(String(n || '').trim().split(/\s+/)[0] || 'there');
  const cta = `<p>Want details or a quote? Just reply to this email, call/text <strong>509-866-6388</strong>, or <a href="${FORM_URL}" style="color:#7FC4E8;">request an estimate online</a>.</p>`;

  // Plan reminders: skip anyone who already has a recurring invoice (they're probably on a plan).
  const active = PLAN_REMINDERS.filter((p) => inWindow(md, p.from, p.to));
  if (active.length) {
    const { data: recur } = await supabase.from('invoices').select('customer_id').neq('recurring_interval', 'none');
    const onPlan = new Set((recur || []).map((r: any) => r.customer_id));
    for (const p of active) {
      let n = 0;
      for (const c of mailable) {
        if (n >= 20) break;
        if (onPlan.has(c.id)) continue;
        if (done.has(`${p.kind}|${String(c.email).toLowerCase()}|${today.slice(0, 4)}`)) continue;
        await queueMail({ kind: p.kind, to: c.email, toName: c.name, subject: p.subject, html: wrapEmail(p.heading, p.body(first(c.name)) + cta) });
        n++;
      }
    }
  }

  // Backflow test reminders: from 30 days before the due date until 14 days after it, once per due date.
  let b = 0;
  for (const c of mailable) {
    if (b >= 20) break;
    const due = String(c.backflow_due_date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) continue;
    const d = daysBetween(today, due);
    if (d > 30 || d < -14) continue;
    const subject = `Backflow test due ${formatDateNice(due)}`;
    if (done.has(`backflow-reminder|${String(c.email).toLowerCase()}|${subject}`)) continue;
    const when = d < 0 ? `was due on ${formatDateNice(due)}` : `is due on ${formatDateNice(due)}`;
    await queueMail({
      kind: 'backflow-reminder', to: c.email, toName: c.name, subject,
      html: wrapEmail('Backflow test reminder', `<p>Hi ${first(c.name)},</p><p>Our records show your backflow assembly test ${when}. Annual testing is usually required by your water provider, and we're happy to take care of it for you.</p>${cta}`),
    });
    b++;
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  try {
    const requestUrl = new URL(req.url);
    const only = requestUrl.searchParams.get('only');
    const manual = requestUrl.searchParams.get('manual') === '1';
    const automationKey = only === 'radar' ? 'lead-radar' : only === 'queue' ? 'hourly-payment-queue' : 'daily-operations';
    if (!manual && await automationPaused()) {
      await recordAutomationRun(automationKey, 'paused', {}, 'Scheduled automations are paused.');
      return new Response(JSON.stringify({ ok: true, paused: true, message: 'Scheduled automations are paused.' }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }
    // ?only=radar -> just the lead radar (used by the app's "Scan now" button)
    if (only === 'radar') {
      await runLeadRadar().catch((e) => errors.push(`runLeadRadar: ${e.message}`));
      await recordAutomationRun('lead-radar', errors.length ? 'warning' : 'success', { checked: radarDebug.checked, candidates: radarDebug.candidates, added: radarDebug.added, errors: errors.length });
      return new Response(JSON.stringify({ ok: true, errors, radar: radarDebug }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }
    // ?only=queue -> just the fast jobs: charge requests, due card charges, and the heads-up email.
    // Used by the hourly timer and the app's "Check now" button.
    if (new URL(req.url).searchParams.get('only') === 'queue') {
      await runDueCharges().catch((e) => errors.push(`runDueCharges: ${e.message}`));
      await runAutoChargeQueue().catch((e) => errors.push(`runAutoChargeQueue: ${e.message}`));
      await sendApprovalDigest().catch((e) => errors.push(`sendApprovalDigest: ${e.message}`));
      await recordAutomationRun('hourly-payment-queue', errors.length ? 'warning' : 'success', { found: queueDebug.found, queued: queueDebug.queuedNow, waiting: newlyQueued.length, errors: errors.length });
      return new Response(JSON.stringify({ ok: true, version: 'ops-1', errors, queue: queueDebug, waiting: newlyQueued.length }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }
    await runJobReminders();
    await runEstimateFollowups();
    await runRecurringInvoices();
    await runDueCharges().catch((e) => errors.push(`runDueCharges: ${e.message}`));
    await runSeasonalReminders().catch((e) => errors.push(`runSeasonalReminders: ${e.message}`));
    await runAutoChargeQueue().catch((e) => errors.push(`runAutoChargeQueue: ${e.message}`));
    await sendApprovalDigest().catch((e) => errors.push(`sendApprovalDigest: ${e.message}`));
    await runUnansweredReminder().catch((e) => errors.push(`runUnansweredReminder: ${e.message}`));
    await runLeadRadar().catch((e) => errors.push(`runLeadRadar: ${e.message}`));
    await recordAutomationRun('daily-operations', errors.length ? 'warning' : 'success', { sent: sentCount, queued: queueDebug.queuedNow, radar_added: radarDebug.added, errors: errors.length });
    return new Response(JSON.stringify({ ok: true, version: 'ops-1', sentCount, errors, queue: queueDebug, radar: radarDebug }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 500, headers: corsHeaders });
  }
});