// Supabase Edge Function: send-notifications
// Paste this into Supabase Dashboard -> Edge Functions -> send-notifications -> Code, then Deploy.
// Handles emailing estimates, invoices, job reminders, and review requests.
// Secrets needed (Edge Functions -> Manage secrets):
//   GMAIL_USER, GMAIL_APP_PASSWORD, SUPABASE_SERVICE_ROLE_KEY (usually pre-set), SUPABASE_URL (pre-set)
//
// CHANGE: new type 'review-campaign' (batch review requests, one personalized email each).
//
// CHANGE: emailed estimates now have a small "Decline this estimate" link under the Accept button.
//
// CHANGE: new types 'card-setup-link' (save a customer's card via Stripe) and
// 'autocharge-approve' (approve an automatic card charge from the Outbox).
//
// CHANGE: new type 'outbox-send' sends an email approved in the app's Outbox tab.
//
// CHANGE (earlier): estimate AND invoice emails now end with a clear
// Subtotal -> Discount (only if any) -> Tax (rate%) -> Total block instead of
// just "Total". Discount lines (negative-price items) show as -$X.XX and tax
// is charged on the amount after the discount.
//
// CHANGE: email header tagline is now "High-Efficiency Sprinklers | Low-Maintenance Landscaping".
//
// CHANGE: estimate emails also list files attached to the estimate (links).
//
// Earlier changes kept: line-item notes + per-line totals, overall notes,
// "Accept This Estimate" button (public_token generated on first send),
// Pay now button on invoices.

import { createClient } from 'jsr:@supabase/supabase-js@2';
import { SMTPClient } from 'https://deno.land/x/denomailer@1.6.0/mod.ts';

const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

// Only someone signed in to the app may use this function (public sign-up is
// off, so that means you and your team). The public app key alone is not enough.
async function isSignedIn(req: Request) {
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return false;
  const { data, error } = await supabase.auth.getUser(token);
  return !error && !!data?.user;
}
const ACCEPT_URL_BASE = `${Deno.env.get('SUPABASE_URL')}/functions/v1/public-lead-intake`;
// Page (in the GitHub Pages quote-page folder) where a customer confirms they want to decline.
const DECLINE_PAGE_BASE = 'https://ecohaven-solutions.github.io/jobber-clone-4/quote-page/decline.html';

// CORS: without this, browsers block the request before it ever reaches
// this function -- required for calling from the phone app's website.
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

function formatFileSize(bytes: number) {
  const n = Number(bytes) || 0;
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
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
  // Collapse all whitespace/newlines to single spaces -- multi-line HTML
  // triggers a quoted-printable soft-line-break bug that leaks raw "=20"
  // text into the rendered email on some clients.
  return html.replace(/\s+/g, ' ').trim();
}

function safeSubject(s: string) {
  return String(s || '')
    .replace(/[–—]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 70);
}

async function sendMail(to: string, subject: string, html: string) {
  const gmailUser = Deno.env.get('GMAIL_USER');
  const gmailAppPassword = Deno.env.get('GMAIL_APP_PASSWORD');
  if (!gmailUser || !gmailAppPassword) throw new Error('Gmail credentials not configured in function secrets.');

  const client = new SMTPClient({
    connection: {
      hostname: 'smtp.gmail.com',
      port: 465,
      tls: true,
      auth: {
        username: gmailUser,
        password: gmailAppPassword,
      },
    },
  });

  await client.send({
    from: `EcoHaven Solutions LLC <${gmailUser}>`,
    to,
    subject: safeSubject(subject),
    content: 'This email requires an HTML-capable viewer.',
    html,
  });

  await client.close();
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

// ---- Stripe (saved cards / automatic payments) ----
// How many days before an automatic card charge the customer is emailed the invoice.
const AUTOCHARGE_NOTICE_DAYS = 3;

async function stripePost(path: string, params: Record<string, string>) {
  const key = Deno.env.get('STRIPE_RESTRICTED_KEY');
  if (!key) throw new Error('STRIPE_RESTRICTED_KEY is not set in the function secrets.');
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: 'POST',
    headers: { Authorization: `Basic ${btoa(`${key}:`)}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || 'Stripe request failed');
  return data;
}
function todayStr() {
  return new Date().toISOString().slice(0, 10);
}
function addDays(dateStr: string, days: number) {
  const d = new Date(`${dateStr}T00:00:00`);
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }
  if (!(await isSignedIn(req))) {
    return new Response(JSON.stringify({ ok: false, error: 'Please sign in to the app first.' }), { status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
  }
  try {
    const reqBody = await req.json();
    const { type, id, email: wantEmail } = reqBody;

    // Sends an email that was waiting in the app's Outbox tab (approved by Justen).
    if (type === 'outbox-send') {
      const { data: row } = await supabase.from('email_outbox').select('*').eq('id', id).single();
      if (!row) return new Response(JSON.stringify({ ok: false, error: 'Not found' }), { status: 404, headers: corsHeaders });
      if (row.status !== 'pending') {
        return new Response(JSON.stringify({ ok: false, error: `This email was already ${row.status}.` }), { status: 400, headers: corsHeaders });
      }
      try {
        await sendMail(row.to_email, row.subject, row.html);
      } catch (mailErr) {
        await supabase.from('email_outbox').update({ error: String(mailErr && mailErr.message ? mailErr.message : mailErr) }).eq('id', id);
        throw mailErr;
      }
      await supabase.from('email_outbox').update({ status: 'sent', decided_at: new Date().toISOString(), error: null }).eq('id', id);
      return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
    }

    // Customer record -> create a Stripe "save your card" link (and optionally email it).
    if (type === 'card-setup-link') {
      const { data: customer } = await supabase.from('customers').select('*').eq('id', id).single();
      if (!customer) return new Response(JSON.stringify({ ok: false, error: 'Customer not found' }), { status: 404, headers: corsHeaders });

      let stripeCustomerId = customer.stripe_customer_id;
      if (!stripeCustomerId) {
        const params: Record<string, string> = { name: customer.name, 'metadata[customer_id]': String(customer.id) };
        if (customer.email) params.email = customer.email;
        if (customer.phone) params.phone = customer.phone;
        const sc = await stripePost('customers', params);
        stripeCustomerId = sc.id;
        await supabase.from('customers').update({ stripe_customer_id: stripeCustomerId }).eq('id', id);
      }

      const consentText =
        'By saving your card you authorize EcoHaven Solutions LLC to charge it for your service invoices. Amounts may change from month to month with the work done, and we will email you each invoice before it is charged. Questions? Call/text 509-866-6388.';
      const session = await stripePost('checkout/sessions', {
        mode: 'setup',
        customer: stripeCustomerId,
        'payment_method_types[0]': 'card',
        success_url: 'https://ecohavenpro.com/?card=saved',
        cancel_url: 'https://ecohavenpro.com/',
        'metadata[customer_id]': String(customer.id),
        'setup_intent_data[metadata][customer_id]': String(customer.id),
        'custom_text[submit][message]': consentText,
      });

      let emailed = false;
      if (wantEmail) {
        if (!customer.email) return new Response(JSON.stringify({ ok: false, error: 'No email on file for this customer' }), { status: 400, headers: corsHeaders });
        const bodyHtml = `
          <p>Hi ${escapeHtml(customer.name)}, tap below to save a card for automatic payments on your service. It takes about a minute, and the link works for 24 hours.</p>
          <div style="text-align:center;margin:22px 0;">
            <a href="${session.url}" style="display:inline-block;background:#5FBF3E;color:#fff;text-decoration:none;font-weight:700;padding:13px 24px;border-radius:8px;">Save My Card</a>
          </div>
          <p style="font-size:13px;color:#C4C4BC;">${escapeHtml(consentText)}</p>
        `;
        await sendMail(customer.email, 'Set up automatic payments - EcoHaven', wrapEmail('Set up automatic payments', bodyHtml));
        emailed = true;
      }
      return new Response(JSON.stringify({ ok: true, url: session.url, emailed }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
    }

    // Outbox: you approved an automatic card charge. Emails the customer the
    // invoice with the charge date; the daily job charges the card on that date.
    if (type === 'autocharge-approve') {
      const fail = (error: string, status = 400) => new Response(JSON.stringify({ ok: false, error }), { status, headers: corsHeaders });
      const { data: row } = await supabase.from('email_outbox').select('*').eq('id', id).single();
      if (!row) return fail('Not found', 404);
      if (row.status !== 'pending') return fail(`This was already ${row.status}.`);
      if (row.kind !== 'autocharge' || !row.invoice_id) return fail('This is not an automatic-charge item.');

      const { data: invoice } = await supabase.from('invoices').select('*').eq('id', row.invoice_id).single();
      if (!invoice) return fail('Invoice no longer exists.');
      if (invoice.status === 'paid') return fail('This invoice is already paid.');
      if (!invoice.auto_charge) return fail('Automatic charging is turned off on this invoice.');
      const { data: customer } = await supabase.from('customers').select('*').eq('id', invoice.customer_id).single();
      if (!customer?.stripe_payment_method_id) return fail('This customer has no saved card yet.');
      if (!customer.email) return fail('This customer has no email on file for the charge notice.');

      const { data: items } = await supabase.from('invoice_items').select('*').eq('invoice_id', invoice.id);
      const lineAmounts = (items || []).map((i: any) => i.quantity * i.unit_price);
      const subtotal = lineAmounts.filter((a: number) => a > 0).reduce((s: number, a: number) => s + a, 0);
      const discount = -lineAmounts.filter((a: number) => a < 0).reduce((s: number, a: number) => s + a, 0);
      const net = subtotal - discount;
      const tax = net * ((invoice.tax_rate || 0) / 100);
      const total = net + tax;
      const totalCents = Math.round(total * 100);
      if (totalCents <= 0) return fail('Invoice total must be greater than $0.');

      const chargeOn = addDays(todayStr(), AUTOCHARGE_NOTICE_DAYS);
      const card = `${customer.card_brand ? customer.card_brand.charAt(0).toUpperCase() + customer.card_brand.slice(1) : 'card'} ending ${customer.card_last4 || '????'}`;
      const notesHtml = invoice.notes ? `<p style="font-size:13px;color:#C4C4BC;margin-top:14px;">${escapeHtml(invoice.notes)}</p>` : '';
      const bodyHtml = `
        <p>Hi ${escapeHtml(customer.name)}, here is your invoice from EcoHaven Solutions LLC.</p>
        <p style="font-weight:700;">As agreed, ${currency(total)} will be charged automatically to your ${escapeHtml(card)} on ${formatDateNice(chargeOn)}.</p>
        ${itemsTable(items || [])}
        ${totalsBlock(subtotal, discount, invoice.tax_rate || 0, tax, total)}
        ${notesHtml}
        <p style="margin-top:16px;font-size:13px;color:#C4C4BC;">If anything looks wrong, reply to this email or call/text 509-866-6388 before ${formatDateNice(chargeOn)} and we will fix it.</p>
        ${invoice.payment_link_url ? `<div style="text-align:center;margin-top:18px;"><a href="${invoice.payment_link_url}" style="background:#3E7C98;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:700;">Pay now instead</a></div>` : ''}
      `;
      const shortDate = new Date(`${chargeOn}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      await sendMail(customer.email, `Invoice ${invoice.number}: auto payment ${shortDate}`, wrapEmail(`Invoice: ${invoice.title}`, bodyHtml));

      await supabase.from('invoices').update({ charge_on: chargeOn, charge_amount_cents: totalCents, charge_error: null }).eq('id', invoice.id);
      await supabase.from('email_outbox').update({ status: 'sent', decided_at: new Date().toISOString(), error: null }).eq('id', id);
      return new Response(JSON.stringify({ ok: true, chargeOn }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
    }

    // Review campaign: one separate, personalized email per customer (not BCC),
    // each with a "Leave a Review" button. The app sends customers in small
    // groups so no single call runs too long. { test: true } sends one sample to yourself.
    if (type === 'review-campaign') {
      const fail = (error: string, status = 400) => new Response(JSON.stringify({ ok: false, error }), { status, headers: corsHeaders });
      const { data: settingRow } = await supabase.from('settings').select('value').eq('key', 'google_review_url').single();
      const reviewUrl = settingRow?.value;
      if (!reviewUrl) return fail('Set your Google review link in Settings first.');
      const gmailUser = Deno.env.get('GMAIL_USER');
      const gmailAppPassword = Deno.env.get('GMAIL_APP_PASSWORD');
      if (!gmailUser || !gmailAppPassword) return fail('Gmail credentials not configured in function secrets.', 500);

      const note = String(reqBody.message || '').trim().slice(0, 1000);
      let recipients: any[] = [];
      let requested = 0;
      if (reqBody.test) {
        recipients = [{ id: null, name: 'there', email: gmailUser }];
        requested = 1;
      } else {
        const ids = (Array.isArray(reqBody.customerIds) ? reqBody.customerIds : []).map(Number).filter((n: number) => n > 0).slice(0, 40);
        if (!ids.length) return fail('No customers selected.');
        requested = ids.length;
        const { data: custs } = await supabase.from('customers').select('id, name, email, exclude_from_mass_comms').in('id', ids);
        // Skips anyone without an email or who opted out of mass messages, even if selected.
        recipients = (custs || []).filter((c: any) => c.email && !c.exclude_from_mass_comms);
      }

      const client = new SMTPClient({
        connection: { hostname: 'smtp.gmail.com', port: 465, tls: true, auth: { username: gmailUser, password: gmailAppPassword } },
      });
      let sentCount = 0;
      const failed: { name: string; error: string }[] = [];
      const sentIds: number[] = [];
      try {
        for (const r of recipients) {
          try {
            const first = String(r.name || '').trim().split(/\s+/)[0] || 'there';
            const bodyHtml = `
              <p>Hi ${escapeHtml(first)}, thank you for choosing EcoHaven Solutions LLC this year! We're a small local business, and reviews from customers like you make a huge difference.</p>
              ${note ? `<p>${escapeHtml(note)}</p>` : ''}
              <p>If you have a minute, would you mind sharing how we did?</p>
              <div style="text-align:center;margin:22px 0;">
                <a href="${reviewUrl}" style="display:inline-block;background:#5FBF3E;color:#fff;text-decoration:none;font-weight:700;padding:13px 24px;border-radius:8px;">Leave a Review</a>
              </div>
              <p style="font-size:13px;color:#C4C4BC;">It only takes a minute, and we truly appreciate it. If anything wasn't right, just reply to this email or call/text 509-866-6388 and we'll make it right. Prefer not to get emails like this? Just reply and let us know.</p>
            `;
            await client.send({
              from: `EcoHaven Solutions LLC <${gmailUser}>`,
              to: r.email,
              subject: safeSubject('Quick favor - how did we do?'),
              content: `Hi ${first}, thank you for choosing EcoHaven Solutions LLC this year! Would you share how we did? ${reviewUrl}`,
              html: wrapEmail('How did we do?', bodyHtml),
            });
            sentCount++;
            if (r.id) sentIds.push(r.id);
          } catch (sendErr) {
            failed.push({ name: r.name || r.email, error: String(sendErr && sendErr.message ? sendErr.message : sendErr) });
          }
        }
      } finally {
        try {
          await client.close();
        } catch (_e) {
          // ignore
        }
      }
      if (sentIds.length) {
        // remembers who was asked (needs add_review_campaign.sql; quietly skipped if not run yet)
        await supabase.from('customers').update({ review_requested_at: new Date().toISOString() }).in('id', sentIds);
      }
      return new Response(JSON.stringify({ ok: true, sentCount, failed, skipped: requested - recipients.length }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
    }

    if (type === 'estimate' || type === 'invoice') {
      const table = type === 'estimate' ? 'quotes' : 'invoices';
      const { data: doc } = await supabase.from(table).select('*').eq('id', id).single();
      if (!doc) return new Response(JSON.stringify({ ok: false, error: 'Not found' }), { status: 404, headers: corsHeaders });
      const { data: customer } = await supabase.from('customers').select('*').eq('id', doc.customer_id).single();
      if (!customer?.email) return new Response(JSON.stringify({ ok: false, error: 'No email on file' }), { status: 400, headers: corsHeaders });
      const itemsTableName = type === 'estimate' ? 'quote_items' : 'invoice_items';
      const fkColumn = type === 'estimate' ? 'quote_id' : 'invoice_id';
      const { data: items } = await supabase.from(itemsTableName).select('*').eq(fkColumn, id);

      // Discounts are saved as line items with a NEGATIVE price. Subtotal is
      // the positive items only; the discount gets its own row; tax is
      // charged on (subtotal - discount).
      const lineAmounts = (items || []).map((i: any) => i.quantity * i.unit_price);
      const subtotal = lineAmounts.filter((a: number) => a > 0).reduce((s: number, a: number) => s + a, 0);
      const discount = -lineAmounts.filter((a: number) => a < 0).reduce((s: number, a: number) => s + a, 0);
      const net = subtotal - discount;
      const tax = net * ((doc.tax_rate || 0) / 100);
      const total = net + tax;
      const label = type === 'estimate' ? `Estimate: ${doc.title}` : `Invoice: ${doc.title}`;

      // Estimates only: make sure this one has a public_token so it can be
      // accepted online, generating one now if it doesn't have one yet
      // (an estimate built manually in the app won't already have one --
      // only ones that came in through the public quote form do).
      let publicToken: string | null = type === 'estimate' ? doc.public_token || null : null;
      if (type === 'estimate' && !publicToken) {
        publicToken = crypto.randomUUID();
        await supabase.from('quotes').update({ public_token: publicToken }).eq('id', id);
      }

      // Estimates only: list any files attached to the estimate as download
      // links (table quote_attachments). If the table doesn't exist yet the
      // query just returns an error and the email goes out without the list.
      let attachmentsHtml = '';
      if (type === 'estimate') {
        const { data: atts } = await supabase
          .from('quote_attachments')
          .select('*')
          .eq('quote_id', id)
          .order('created_at');
        if (atts && atts.length) {
          attachmentsHtml = `<div style="margin-top:18px;"><div style="font-size:13px;font-weight:700;margin-bottom:6px;">Attachments</div>${atts
            .map(
              (a: any) =>
                `<div style="margin:4px 0;font-size:14px;"><a href="${encodeURI(a.file_url)}" style="color:#8CC9E6;text-decoration:underline;">${escapeHtml(a.name)}</a>${a.size_bytes ? ` <span style="font-size:12px;color:#A9AC9E;">(${formatFileSize(a.size_bytes)})</span>` : ''}</div>`,
            )
            .join('')}</div>`;
        }
      }

      const overallNotesHtml = doc.notes
        ? `<p style="font-size:13px;color:#C4C4BC;margin-top:14px;">${escapeHtml(doc.notes)}</p>`
        : '';
      const acceptButtonHtml =
        type === 'estimate'
          ? `
        <div style="text-align:center;margin:22px 0;">
          <a href="${ACCEPT_URL_BASE}?accept=${publicToken}" style="display:inline-block;background:#5FBF3E;color:#fff;text-decoration:none;font-weight:700;padding:13px 24px;border-radius:8px;">Accept This Estimate</a>
        </div>
        <div style="text-align:center;margin:-8px 0 18px;">
          <a href="${DECLINE_PAGE_BASE}?token=${publicToken}" style="font-size:13px;color:#A9AC9E;text-decoration:underline;">Not interested? Decline this estimate</a>
        </div>
      `
          : '';

      const bodyHtml = `
        <p>Hi ${escapeHtml(customer.name)}, here is your ${type} from EcoHaven Solutions LLC.</p>
        ${itemsTable(items || [])}
        ${totalsBlock(subtotal, discount, doc.tax_rate || 0, tax, total)}
        ${overallNotesHtml}
        ${attachmentsHtml}
        ${acceptButtonHtml}
        ${doc.payment_link_url ? `<div style="text-align:center;margin-top:18px;"><a href="${doc.payment_link_url}" style="background:#3E7C98;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:700;">Pay now</a></div>` : ''}
      `;
      await sendMail(customer.email, `${label} - EcoHaven`, wrapEmail(label, bodyHtml));

      if (type === 'estimate') {
        await supabase.from('quotes').update({ sent_at: doc.sent_at || new Date().toISOString() }).eq('id', id);
      }
      return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
    }

    if (type === 'job-reminder' || type === 'review-request') {
      const { data: job } = await supabase.from('jobs').select('*').eq('id', id).single();
      if (!job) return new Response(JSON.stringify({ ok: false, error: 'Not found' }), { status: 404, headers: corsHeaders });
      const { data: customer } = await supabase.from('customers').select('*').eq('id', job.customer_id).single();
      if (!customer?.email) return new Response(JSON.stringify({ ok: false, error: 'No email on file' }), { status: 400, headers: corsHeaders });

      if (type === 'job-reminder') {
        const bodyHtml = job.scheduled_date
          ? `<p>Hi ${escapeHtml(customer.name)}, reminder that we have you scheduled for:</p><p style="font-weight:600;">${escapeHtml(job.title)}</p><p>${formatDateNice(job.scheduled_date)}${job.scheduled_time ? ` at ${formatTimeNice(job.scheduled_time)}` : ''}</p>`
          : `<p>Hi ${escapeHtml(customer.name)}, we have you down for "${escapeHtml(job.title)}" -- we'll follow up soon to schedule a time.</p>`;
        await sendMail(customer.email, `Reminder: ${job.title}`, wrapEmail('See you soon!', bodyHtml));
        await supabase.from('jobs').update({ reminder_sent: 1 }).eq('id', id);
      } else {
        const { data: settingRow } = await supabase.from('settings').select('value').eq('key', 'google_review_url').single();
        const reviewUrl = settingRow?.value;
        if (!reviewUrl) return new Response(JSON.stringify({ ok: false, error: 'No review link set' }), { status: 400, headers: corsHeaders });
        const bodyHtml = `<p>Hi ${escapeHtml(customer.name)}, thanks for choosing us for "${escapeHtml(job.title)}"!</p><div style="text-align:center;margin-top:16px;"><a href="${reviewUrl}" style="background:#3E7C98;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:700;">Leave a review</a></div>`;
        await sendMail(customer.email, `Thanks from EcoHaven Solutions LLC!`, wrapEmail('How did we do?', bodyHtml));
        await supabase.from('jobs').update({ review_requested: 1 }).eq('id', id);
      }
      return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
    }

    return new Response(JSON.stringify({ ok: false, error: 'Unknown type' }), { status: 400, headers: corsHeaders });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 500, headers: corsHeaders });
  }
});
