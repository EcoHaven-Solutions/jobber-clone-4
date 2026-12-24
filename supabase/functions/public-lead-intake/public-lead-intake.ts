// Supabase Edge Function: public-lead-intake
//
// CHANGE: POST { declineEstimate: token, reason } marks an estimate Declined (used by quote-page/decline.html).
//
// CHANGE (latest): &kind=text&body=... logs an incoming TEXT in the same list as missed calls.
// CHANGE: GET ?reviewlinks=1 (review page) and GET ?missedcall=1&key=...&number=... (missed-call list).
//   Add a secret named MISSED_CALL_KEY (any long random text) under Edge Functions -> Secrets.
// CHANGE: accepts up to 6 photos from the estimate form (body.photos), saves them
// to storage and the lead_photos table (run add_lead_photos.sql once first).
// Paste into Supabase Dashboard -> Edge Functions -> public-lead-intake -> replace all code -> Deploy.
// IMPORTANT: "Enforce JWT verification" should stay OFF -- this is
// meant to be called by anonymous website visitors with no login at all,
// AND to be hit as a plain GET link (no auth) when a customer clicks
// "Accept This Estimate" in their email.
// Secrets needed for the pricing email: GMAIL_USER, GMAIL_APP_PASSWORD
// (same ones send-notification already uses).
// Requires the SQL in add_lead_estimate_link.sql to have been run first
// (adds quotes.lead_id and quotes.public_token, makes quotes.customer_id
// nullable) and add_address_to_leads.sql (adds leads.address).
//
// CHANGE (this version): email header tagline is now
// "High-Efficiency Sprinklers | Low-Maintenance Landscaping". Nothing else changed.
//
// CURRENT BEHAVIOR, main quote form (services selected):
//   1. Always creates a Lead (for Justen to review/manage).
//   2. If the customer picked at least one service, ALSO creates a real
//      Estimate ("quotes" row + "quote_items") linked to that Lead via
//      lead_id -- NOT to a Customer. customer_id stays null until Justen
//      manually converts the Lead to a Customer from the app (at which
//      point the app re-points this same estimate's customer_id at the
//      new Customer automatically -- see phone-app/supabase-api.js).
//   3. If they also gave an email, they get an instant pricing email with
//      an "Accept This Estimate" button. Clicking it is a plain GET back
//      to this same function (?accept=<public_token>) that flips the
//      estimate's status to "approved" (the same status the app already
//      uses for an accepted/converted estimate), then redirects the
//      browser to quote-page/accepted.html (a small static confirmation
//      page hosted on GitHub Pages) -- no login, no e-signature, just a
//      status flip so Justen knows to follow up and get them scheduled.
//      IMPORTANT: this function can't just return the confirmation HTML
//      directly -- Supabase forces Content-Type: text/plain plus a
//      sandboxed CSP on anything Edge Functions try to serve as a
//      webpage (an anti-phishing measure on their end, confirmed by
//      testing, not fixable from function code), so redirecting to a
//      real page on GitHub Pages is required. This also fires off a
//      notification email to Justen himself (sent to GMAIL_USER, the
//      same account the app already sends from) the moment someone
//      accepts, so he doesn't have to go looking for it.
//   4. If no services were selected (just a general message), only the
//      Lead is created -- no estimate, no accept link.
//
// Both the main form and the free-catalog request require name, phone,
// address, AND email -- on the main form, email is what actually delivers
// the instant preliminary estimate and the "Accept This Estimate" link, so
// without it the Lead/Estimate would be created but the customer would
// never see either one. Same reasoning on the catalog request: emailing a
// download link is the only way that feature can deliver the PDF at all.
//
// Yard-size / tier pricing (Budget-Friendly vs Premium, Small/Medium/Large)
// resolves exactly as before -- see resolveServices() below.

import { createClient } from 'jsr:@supabase/supabase-js@2';
import { decodeBase64 } from 'jsr:@std/encoding@1/base64';
import { SMTPClient } from 'https://deno.land/x/denomailer@1.6.0/mod.ts';

const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const FUNCTION_URL = `${Deno.env.get('SUPABASE_URL')}/functions/v1/public-lead-intake`;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

function escapeHtml(str: string) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function currency(n: number) {
  return `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function wrapEmail(heading: string, bodyHtml: string) {
  const html = `
    <div style="max-width:580px;margin:0 auto;font-family:Helvetica,Arial,sans-serif;color:#F5F5F0;background:#3A3A38;border-radius:12px;overflow:hidden;border:1px solid #5A5A55;">
      <div style="background:#3E7C98;padding:24px;text-align:center;color:#fff;">
        <div style="font-size:18px;font-weight:700;">EcoHaven Solutions LLC</div>
        <div style="font-size:13px;color:#D8E0CC;">High-Efficiency Sprinklers | Low-Maintenance Landscaping</div>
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

// Supabase Edge Functions will NOT actually render HTML you return to a
// browser -- confirmed by testing: they force Content-Type: text/plain
// plus a "sandbox" CSP on any response, no matter what headers you set on
// it yourself. This is a deliberate anti-phishing measure (stops people
// hosting arbitrary web pages on a trusted *.supabase.co domain), not a
// bug, and there's no header workaround for it. So instead of trying to
// render a page here, redirect the browser to a real page on GitHub
// Pages (quote-page/accepted.html) which has no such restriction -- the
// actual "mark this estimate approved" work below still happens here,
// server-side, before the redirect; that page just displays the result.
const QUOTE_PAGE_BASE = 'https://ecohaven-solutions.github.io/jobber-clone-4/quote-page';
function redirectToAcceptedPage(status: string, extra?: Record<string, string | undefined>) {
  const url = new URL(`${QUOTE_PAGE_BASE}/accepted.html`);
  url.searchParams.set('status', status);
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (value) url.searchParams.set(key, value);
    }
  }
  return new Response(null, { status: 302, headers: { ...corsHeaders, Location: url.toString() } });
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

async function sendMail(to: string, subject: string, html: string, attachments?: any[]) {
  const gmailUser = Deno.env.get('GMAIL_USER');
  const gmailAppPassword = Deno.env.get('GMAIL_APP_PASSWORD');
  if (!gmailUser || !gmailAppPassword) throw new Error('Gmail credentials not configured.');

  const client = new SMTPClient({
    connection: { hostname: 'smtp.gmail.com', port: 465, tls: true, auth: { username: gmailUser, password: gmailAppPassword } },
  });
  await client.send({
    from: `EcoHaven Solutions LLC <${gmailUser}>`,
    to,
    subject: safeSubject(subject),
    content: 'HTML email.',
    html,
    ...(attachments ? { attachments } : {}),
  });
  await client.close();
}

// Instead of emailing customers automatically, park the email in the
// email_outbox table. It shows up in the app's Outbox tab and is only sent
// when Justen taps Send there.
async function queueMail(row: { kind: string; to: string; toName?: string; subject: string; html: string; quote_id?: number | null; job_id?: number | null }) {
  let dupe = supabase.from('email_outbox').select('id').eq('status', 'pending').eq('kind', row.kind);
  if (row.quote_id) dupe = dupe.eq('quote_id', row.quote_id);
  if (row.job_id) dupe = dupe.eq('job_id', row.job_id);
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
    status: 'pending',
  });
  if (error) throw new Error('Could not queue email (did you run the email_outbox SQL?): ' + error.message);
}

// Set to false to email the website-form estimate to customers immediately
// instead of waiting for approval in the app's Outbox tab.
const QUEUE_WEB_ESTIMATE_EMAIL = false;

// Mirrors the app's own generateDocNumber() (phone-app/supabase-api.js) so
// estimates created from the website use the same style of 4-digit number
// and don't collide with ones created inside the app.
async function generateQuoteNumber() {
  const { data: existing } = await supabase.from('quotes').select('number');
  const taken = new Set((existing || []).map((r: any) => r.number).filter(Boolean));
  const digits = 4;
  while (true) {
    const candidate = String(Math.floor(Math.random() * 9 * 10 ** (digits - 1)) + 10 ** (digits - 1));
    if (!taken.has(candidate)) return candidate;
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  // PHONE-NOTE (lead radar): your phone's automation app (MacroDroid) sends a Facebook / Nextdoor notification here.
  //   POST .../public-lead-intake?radarnote=1&key=<MISSED_CALL_KEY>&source=Facebook   (notification text in the request body)
  // It is saved to radar_posts (run add_radar.sql first) and shows under "Possible leads nearby" in the app.
  {
    const u0 = new URL(req.url);
    if (u0.searchParams.get('radarnote')) {
      const jr = (obj: any, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      try {
        const secret = Deno.env.get('MISSED_CALL_KEY');
        if (!secret || u0.searchParams.get('key') !== secret) return jr({ ok: false, error: 'unauthorized' }, 401);
        let raw = u0.searchParams.get('body') || '';
        if (!raw && req.method === 'POST') raw = await req.text();
        const text = String(raw).replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1500);
        if (text.length < 8) return jr({ ok: false, error: 'empty' }, 400);
        const src = String(u0.searchParams.get('source') || 'Phone alert').replace(/[^A-Za-z0-9 ]/g, '').trim().slice(0, 30) || 'Phone alert';
        const snippet = text.slice(0, 600);
        // Optional link to the original post (the Gmail script passes one when the email has it).
        const linkRaw = String(u0.searchParams.get('link') || '');
        const postUrl = /^https:\/\/([a-z0-9-]+\.)*(facebook|reddit|redditmail|nextdoor)\.com\//i.test(linkRaw) && linkRaw.length < 1500 ? linkRaw : 'note:' + crypto.randomUUID();
        const emailRaw = String(u0.searchParams.get('email') || '');
        const sourceEmailUrl = /^https:\/\/mail\.google\.com\/mail\/u\/\d+\/#(?:all|inbox|label\/[^/]+)\/[A-Za-z0-9_-]+$/i.test(emailRaw) && emailRaw.length < 1000 ? emailRaw : null;
        const since = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
        let dupeQuery = supabase.from('radar_posts').select('id').eq('snippet', snippet);
        if (!sourceEmailUrl) dupeQuery = dupeQuery.gte('created_at', since);
        const { data: dupe, error: dErr } = await dupeQuery.limit(1);
        if (dErr) return jr({ ok: false, error: 'Could not save (did you run add_radar.sql?): ' + dErr.message }, 500);
        if (dupe && dupe.length) {
          if (sourceEmailUrl) await supabase.from('radar_posts').update({ source_email_url: sourceEmailUrl }).eq('id', dupe[0].id);
          return jr({ ok: true, duplicate: true });
        }
        const { error: iErr } = await supabase.from('radar_posts').insert({
          source: src, url: postUrl, source_email_url: sourceEmailUrl, title: text.slice(0, 110), snippet,
          posted_at: new Date().toISOString(), score: 5, why: 'from a phone notification', status: 'new',
        });
        if (iErr) {
          if ((iErr as any).code === '23505') return jr({ ok: true, duplicate: true });
          return jr({ ok: false, error: 'Could not save: ' + iErr.message }, 500);
        }
        return jr({ ok: true });
      } catch (_err) {
        return jr({ ok: false, error: 'failed' }, 500);
      }
    }
  }

  if (req.method === 'GET') {
    const url = new URL(req.url);
    const acceptToken = url.searchParams.get('accept');

    // REVIEW-LINKS: the review page (quote-page/review.html) asks for your Google / Facebook review links.
    if (url.searchParams.get('reviewlinks')) {
      const { data: rows } = await supabase.from('settings').select('key, value').in('key', ['google_review_url', 'facebook_review_url']);
      const map: Record<string, string> = {};
      (rows || []).forEach((r: any) => { map[r.key] = r.value; });
      return new Response(JSON.stringify({ ok: true, google: map['google_review_url'] || '', facebook: map['facebook_review_url'] || '' }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // MISSED-CALL: your phone's automation app calls this when you miss a call.
    //   GET .../public-lead-intake?missedcall=1&key=<MISSED_CALL_KEY>&number=<caller number>
    // It matches the number to a customer or lead (or makes a new lead) and adds it to the
    // "Missed calls" list on the app's Today screen. Needs the secret MISSED_CALL_KEY.
    if (url.searchParams.get('missedcall')) {
      const jm = (obj: any, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      try {
        const secret = Deno.env.get('MISSED_CALL_KEY');
        if (!secret || url.searchParams.get('key') !== secret) return jm({ ok: false, error: 'unauthorized' }, 401);
        const kind = url.searchParams.get('kind') === 'text' ? 'text' : 'call';
        const body = String(url.searchParams.get('body') || '').slice(0, 500);
        let raw = String(url.searchParams.get('number') || '');
        let digits = raw.replace(/\D/g, '');
        let last10 = digits.slice(-10);
        // NOTIFICATION-TRIGGER: when the text came from a saved contact, Google Messages shows the
        // contact's NAME instead of a number. If so, look that name up in Customers, then Leads.
        if (last10.length < 7) {
          const wanted = raw.trim().toLowerCase();
          if (wanted.length >= 3 && /[a-z]/.test(wanted)) {
            const okPhone = (r: any) => String(r.phone || '').replace(/\D/g, '').length >= 7;
            const nm = (r: any) => String(r.name || '').trim().toLowerCase() === wanted;
            const { data: cs } = await supabase.from('customers').select('name, phone');
            let hit = (cs || []).find((r: any) => nm(r) && okPhone(r));
            if (!hit) {
              const { data: ls } = await supabase.from('leads').select('name, phone');
              hit = (ls || []).find((r: any) => nm(r) && okPhone(r));
            }
            if (hit) { raw = String(hit.phone); digits = raw.replace(/\D/g, ''); last10 = digits.slice(-10); }
          }
        }
        if (last10.length < 7) return jm({ ok: false, error: 'no usable number' }, 400);
        const pretty = last10.length === 10 ? `(${last10.slice(0, 3)}) ${last10.slice(3, 6)}-${last10.slice(6)}` : raw;
        const same = (p: any) => String(p || '').replace(/\D/g, '').slice(-10) === last10;

        let customerId: number | null = null;
        let leadId: number | null = null;
        let name = '';
        const { data: custs } = await supabase.from('customers').select('id, name, phone');
        const cust = (custs || []).find((c: any) => same(c.phone));
        if (cust) {
          customerId = cust.id;
          name = cust.name || '';
        } else {
          const { data: lds } = await supabase.from('leads').select('id, name, phone').order('created_at', { ascending: false });
          const lead = (lds || []).find((l: any) => same(l.phone));
          if (lead) {
            leadId = lead.id;
            name = lead.name || '';
          } else if (kind === 'call') {
            // Only missed CALLS from unknown numbers become new leads (texts are often spam / codes).
            const { data: created } = await supabase
              .from('leads')
              .insert({ name: `Missed call ${pretty}`, phone: pretty, source: 'Missed call', notes: 'Called and was not answered.', status: 'new' })
              .select()
              .single();
            leadId = created ? created.id : null;
          }
        }

        const since = new Date(Date.now() - 15 * 60000).toISOString();
        const { data: recent, error: recentErr } = await supabase.from('missed_calls').select('id, call_count, body').eq('phone_digits', last10).eq('kind', kind).eq('status', 'new').gte('created_at', since).limit(1);
        if (recentErr) return jm({ ok: false, error: 'Could not save (did you run add_missed_calls.sql and add_texts.sql?): ' + recentErr.message }, 500);
        if (recent && recent.length) {
          const joined = [recent[0].body, body].filter(Boolean).join(' | ').slice(0, 500);
          await supabase.from('missed_calls').update({ call_count: (recent[0].call_count || 1) + 1, body: joined || null }).eq('id', recent[0].id);
        } else {
          const { error: insErr } = await supabase.from('missed_calls').insert({ phone: pretty, phone_digits: last10, customer_id: customerId, lead_id: leadId, name: name || null, status: 'new', call_count: 1, kind, body: body || null });
          if (insErr) return jm({ ok: false, error: 'Could not save (did you run add_missed_calls.sql and add_texts.sql?): ' + insErr.message }, 500);
        }
        return jm({ ok: true, known: !!(customerId || (leadId && name)), name });
      } catch (err) {
        return jm({ ok: false, error: 'failed' }, 500);
      }
    }

    // VIEW-LINK: a customer opened the link from a text message. Returns the
    // estimate/invoice as JSON so quote-page/view.html can draw it (same look as the email).
    const viewToken = url.searchParams.get('view');
    if (viewToken) {
      const jv = (obj: any, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      try {
        if (!/^[0-9a-fA-F-]{20,64}$/.test(viewToken)) return jv({ ok: false, error: 'notfound' }, 404);
        let kind = 'estimate';
        let { data: doc } = await supabase.from('quotes').select('*').eq('public_token', viewToken).maybeSingle();
        if (!doc) {
          kind = 'invoice';
          const r = await supabase.from('invoices').select('*').eq('public_token', viewToken).maybeSingle();
          doc = r.data;
        }
        if (!doc) return jv({ ok: false, error: 'notfound' }, 404);

        let name = '';
        if (doc.customer_id) {
          const { data: c } = await supabase.from('customers').select('name').eq('id', doc.customer_id).maybeSingle();
          name = c?.name || '';
        } else if (doc.lead_id) {
          const { data: l } = await supabase.from('leads').select('name').eq('id', doc.lead_id).maybeSingle();
          name = l?.name || '';
        }
        const { data: items } = await supabase
          .from(kind === 'estimate' ? 'quote_items' : 'invoice_items')
          .select('*')
          .eq(kind === 'estimate' ? 'quote_id' : 'invoice_id', doc.id);
        let attachments: any[] = [];
        if (kind === 'estimate') {
          const { data: atts } = await supabase.from('quote_attachments').select('name, file_url, size_bytes').eq('quote_id', doc.id);
          attachments = atts || [];
        }
        let reviewUrl: string | null = null;
        if (kind === 'invoice') {
          const { data: rv } = await supabase.from('settings').select('value').eq('key', 'google_review_url').maybeSingle();
          reviewUrl = rv?.value || null;
        }
        return jv({
          ok: true,
          kind,
          review_url: reviewUrl,
          status: doc.status || '',
          number: doc.number || null,
          title: doc.title || '',
          name,
          tax_rate: Number(doc.tax_rate || 0),
          notes: doc.notes || '',
          due_date: doc.due_date || null,
          payment_link_url: doc.payment_link_url || null,
          items: (items || []).map((i: any) => ({ description: i.description, quantity: i.quantity, unit_price: i.unit_price, notes: i.notes || '' })),
          attachments,
        });
      } catch (err) {
        return jv({ ok: false, error: 'failed' }, 500);
      }
    }

    // A customer clicked "Accept This Estimate" in their email.
    if (acceptToken) {
      try {
        const { data: quote } = await supabase.from('quotes').select('id, status, number, title, lead_id').eq('public_token', acceptToken).maybeSingle();
        if (!quote) {
          return redirectToAcceptedPage('notfound');
        }
        if (quote.status === 'approved') {
          return redirectToAcceptedPage('already', { number: quote.number });
        }
        await supabase.from('quotes').update({ status: 'approved' }).eq('id', quote.id);

        // Let Justen know right away, so he doesn't have to notice it on
        // his own by re-opening the Lead or the Estimates tab. Sent to the
        // same Gmail account the app already sends from (GMAIL_USER) --
        // sending to yourself from yourself works fine and lands in the
        // inbox. Never blocks the customer's confirmation page.
        try {
          const gmailUser = Deno.env.get('GMAIL_USER');
          if (gmailUser) {
            let leadLineHtml = '';
            if (quote.lead_id) {
              const { data: lead } = await supabase.from('leads').select('name, phone, address').eq('id', quote.lead_id).maybeSingle();
              if (lead) {
                leadLineHtml = `<p style="margin-top:0;"><strong>${escapeHtml(lead.name)}</strong>${lead.phone ? ' — ' + escapeHtml(lead.phone) : ''}${lead.address ? '<br>' + escapeHtml(lead.address) : ''}</p>`;
              }
            }
            const notifyBodyHtml = `
              ${leadLineHtml}
              <p>${quote.number ? `Estimate #${escapeHtml(quote.number)}` : 'An estimate'}${quote.title ? ` (${escapeHtml(quote.title)})` : ''} was just accepted online.</p>
              <p style="font-size:13px;color:#C4C4BC;">Open the Estimates tab (or the linked Lead) in the app to review it, convert the Lead to a Customer, and get them scheduled.</p>
            `;
            await sendMail(
              gmailUser,
              `Estimate Accepted${quote.number ? ' - #' + quote.number : ''}`,
              wrapEmail('An Estimate Was Accepted ✓', notifyBodyHtml)
            );
          }
        } catch (notifyErr) {
          // Don't fail the customer's accept flow just because the
          // notification email hiccuped -- the estimate's status is
          // already updated either way.
        }

        return redirectToAcceptedPage('accepted', { number: quote.number });
      } catch (err) {
        return redirectToAcceptedPage('error');
      }
    }

    // Plain GET (no ?accept=): the form asks for the list of preset
    // services + categories to show. No price fields are sent to the
    // client here -- the public form never shows prices, by design.
    // Pricing is only resolved server-side.
    try {
      const { data: services } = await supabase.from('line_item_templates').select('id, description, notes, allow_quantity, category, has_tier_pricing, has_size_pricing').order('description');
      const { data: categories } = await supabase.from('service_categories').select('id, name, image_url').order('sort_order');
      return new Response(JSON.stringify({ ok: true, services: services || [], categories: categories || [] }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    } catch (err) {
      return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 500, headers: corsHeaders });
    }
  }

  try {
    const body = await req.json();

    // Honeypot: a hidden field real visitors never fill in. If it's got
    // anything in it, it's almost certainly a bot -- pretend success and
    // silently drop it rather than tipping the bot off.
    if (body.website) {
      return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // A customer confirmed "Decline this estimate" on the decline page (a
    // page with a real button, so email link scanners can't trigger it by
    // accident). Marks the estimate Declined, drops any follow-up emails
    // still waiting in the Outbox for it, and emails Justen.
    if (body.declineEstimate) {
      const json = (obj: any, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      try {
        const token = String(body.declineEstimate).trim().slice(0, 100);
        const reason = String(body.reason || '').trim().slice(0, 500);
        const { data: quote } = await supabase.from('quotes').select('id, status, number, title, lead_id, customer_id').eq('public_token', token).maybeSingle();
        if (!quote) return json({ ok: false, status: 'notfound' }, 404);
        if (quote.status === 'approved') return json({ ok: true, status: 'accepted' });
        if (quote.status === 'declined') return json({ ok: true, status: 'already' });

        await supabase.from('quotes').update({ status: 'declined' }).eq('id', quote.id);
        try {
          await supabase.from('email_outbox').update({ status: 'discarded', decided_at: new Date().toISOString() }).eq('quote_id', quote.id).eq('status', 'pending');
        } catch (_e) {
          // outbox table may not exist yet -- not important here
        }

        try {
          const gmailUser = Deno.env.get('GMAIL_USER');
          if (gmailUser) {
            let who = '';
            if (quote.customer_id) {
              const { data: c } = await supabase.from('customers').select('name, phone').eq('id', quote.customer_id).maybeSingle();
              if (c) who = `<strong>${escapeHtml(c.name)}</strong>${c.phone ? ' - ' + escapeHtml(c.phone) : ''}`;
            } else if (quote.lead_id) {
              const { data: l } = await supabase.from('leads').select('name, phone').eq('id', quote.lead_id).maybeSingle();
              if (l) who = `<strong>${escapeHtml(l.name)}</strong>${l.phone ? ' - ' + escapeHtml(l.phone) : ''}`;
            }
            const notifyBodyHtml = `
              ${who ? `<p style="margin-top:0;">${who}</p>` : ''}
              <p>${quote.number ? `Estimate #${escapeHtml(quote.number)}` : 'An estimate'}${quote.title ? ` (${escapeHtml(quote.title)})` : ''} was just declined online.</p>
              ${reason ? `<p style="font-size:14px;"><strong>Reason they gave:</strong> ${escapeHtml(reason)}</p>` : ''}
              <p style="font-size:13px;color:#C4C4BC;">It is now marked Declined in the Estimates tab, and any follow-up emails for it were removed.</p>
            `;
            await sendMail(gmailUser, `Estimate Declined${quote.number ? ' - #' + quote.number : ''}`, wrapEmail('An Estimate Was Declined', notifyBodyHtml));
          }
        } catch (_notifyErr) {
          // the estimate is already marked declined either way
        }
        return json({ ok: true, status: 'declined' });
      } catch (_err) {
        return json({ ok: false, status: 'error' }, 500);
      }
    }

    // Free catalog request -- a separate, much simpler flow from the main
    // estimate form. No services, no tier/size pricing, no Estimate created.
    // Just: log a Lead so Justen sees who asked, then email the PDF as a
    // signed Storage link (never load the file into memory here -- Edge
    // Functions have a real memory ceiling and a multi-MB attachment blew
    // past it during testing). The PDF lives in a Storage bucket named
    // "catalogs", file "drought-tolerant-catalog.pdf".
    if (body.catalogRequest === true) {
      const catName = (body.name || '').toString().trim().slice(0, 200);
      const catEmail = (body.email || '').toString().trim().slice(0, 200);
      const catPhone = (body.phone || '').toString().trim().slice(0, 50);
      const catAddress = (body.address || '').toString().trim().slice(0, 300);

      if (!catName) {
        return new Response(JSON.stringify({ ok: false, error: 'Name is required.' }), { status: 400, headers: corsHeaders });
      }
      if (!catPhone) {
        return new Response(JSON.stringify({ ok: false, error: 'Phone number is required.' }), { status: 400, headers: corsHeaders });
      }
      if (!catAddress) {
        return new Response(JSON.stringify({ ok: false, error: 'Address is required.' }), { status: 400, headers: corsHeaders });
      }
      // Email stays required here (unlike the main form) since it's the only
      // way this feature can actually deliver the catalog -- no email, no
      // way to send the download link.
      if (!catEmail) {
        return new Response(JSON.stringify({ ok: false, error: 'Email is required so we can send the catalog.' }), { status: 400, headers: corsHeaders });
      }

      try {
        await supabase.from('leads').insert({
          name: catName,
          phone: catPhone,
          email: catEmail,
          address: catAddress,
          notes: 'Requested the free Drought-Tolerant Landscaping Catalog.',
          source: 'Website catalog request',
          status: 'new',
        });
      } catch (err) {
        // Don't block sending the catalog just because the Lead insert hiccuped.
      }

      try {
        const { data: signedData, error: signError } = await supabase.storage
          .from('catalogs')
          .createSignedUrl('drought-tolerant-catalog.pdf', 60 * 60 * 24 * 30); // link valid 30 days
        if (signError || !signedData?.signedUrl) throw new Error('Catalog file not found in storage.');

        const bodyHtml = `
          <p>Hi ${escapeHtml(catName)}, thanks for your interest! Your free Drought-Tolerant Landscaping Catalog is ready to download below.</p>
          <div style="text-align:center;margin:22px 0;">
            <a href="${signedData.signedUrl}" style="display:inline-block;background:#5FBF3E;color:#fff;text-decoration:none;font-weight:700;padding:13px 24px;border-radius:8px;">Download Your Catalog (PDF)</a>
          </div>
          <p style="margin-top:16px;font-size:13px;color:#C4C4BC;">
            Ready to get started, or have a question about anything in the catalog?
            Just reply to this email or call/text 509-866-6388 -- we're happy to help.
          </p>
        `;
        await sendMail(
          catEmail,
          'Your Free Drought-Tolerant Landscaping Catalog',
          wrapEmail('Your Free Catalog Is Ready', bodyHtml)
        );

        return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        console.error('Catalog send failed:', err && err.message ? err.message : err);
        return new Response(
          JSON.stringify({ ok: false, error: 'Could not send the catalog email right now. Please call/text 509-866-6388 instead.' }),
          { status: 500, headers: corsHeaders }
        );
      }
    }

    const name = (body.name || '').toString().trim().slice(0, 200);
    const phone = (body.phone || '').toString().trim().slice(0, 50);
    const email = (body.email || '').toString().trim().slice(0, 200);
    const address = (body.address || '').toString().trim().slice(0, 300);
    const notes = (body.message || '').toString().trim().slice(0, 2000);
    const referrerName = (body.referrerName || '').toString().trim().slice(0, 100);
    const referrerCode = (body.referrerCode || '').toString().trim().toUpperCase().slice(0, 12);
    const requestedDate = (body.requestedDate || '').toString().trim().slice(0, 10);
    const requestedTimeWindow = (body.requestedTimeWindow || '').toString().trim().slice(0, 20);
    // selectedServices: [{ id, quantity, tier, size }]. Also accept the older
    // selectedServiceIds format (plain array of ids, quantity 1 each,
    // budget tier, medium size) so nothing breaks if an older cached copy of
    // the form is still live.
    const rawSelections: any[] = Array.isArray(body.selectedServices)
      ? body.selectedServices
      : Array.isArray(body.selectedServiceIds)
        ? body.selectedServiceIds.map((id: any) => ({ id, quantity: 1 }))
        : [];
    const selections = rawSelections
      .slice(0, 50)
      .map((s) => ({
        id: Number(s.id),
        quantity: Math.max(0.01, Number(s.quantity) || 1),
        detail: (s.detail || '').toString().trim().slice(0, 300),
        tier: s.tier === 'budget' ? 'budget' : 'premium',
        size: ['small', 'medium', 'large'].includes(s.size) ? s.size : 'medium',
      }))
      .filter((s) => Number.isFinite(s.id));

    if (!name) {
      return new Response(JSON.stringify({ ok: false, error: 'Name is required.' }), { status: 400, headers: corsHeaders });
    }
    if (!phone) {
      return new Response(JSON.stringify({ ok: false, error: 'Phone number is required.' }), { status: 400, headers: corsHeaders });
    }
    if (!address) {
      return new Response(JSON.stringify({ ok: false, error: 'Address is required.' }), { status: 400, headers: corsHeaders });
    }

    let referrerCustomer: { id: number; name: string } | null = null;
    if (/^EH[A-F0-9]{10}$/.test(referrerCode)) {
      try {
        const { data, error } = await supabase.from('customers').select('id,name').eq('referral_code', referrerCode).maybeSingle();
        if (!error && data) referrerCustomer = data;
      } catch (err) {
        console.error('Referral lookup failed.');
      }
    }
    // Email is required on the main form too -- it's the only way the
    // instant preliminary estimate (and the "Accept This Estimate" link)
    // actually gets delivered, so a submission with no email would create
    // a Lead/Estimate that never reaches the customer at all.
    if (!email) {
      return new Response(JSON.stringify({ ok: false, error: 'Email is required.' }), { status: 400, headers: corsHeaders });
    }

    let selectedServices: any[] = [];
    let totalMin = 0;
    let totalMax = 0;
    if (selections.length) {
      const { data } = await supabase.from('line_item_templates').select('*').in('id', selections.map((s) => s.id));
      selectedServices = (data || []).map((svc: any) => {
        const match = selections.find((s) => s.id === svc.id);
        const tier = match ? match.tier : 'premium';
        const size = match ? match.size : 'medium';
        // Step 1: resolve the tier price -- this is the "Medium" price for
        // whichever tier was picked. unit_price/unit_price_max are the
        // always-required Premium/standard range and are the default. Only
        // switch to the cheaper budget_price range when this item actually
        // offers tiering AND the customer picked Budget-Friendly AND a
        // distinct budget price was set.
        const useBudget = !!svc.has_tier_pricing && tier === 'budget' && svc.budget_price != null;
        let unit_price = useBudget ? Number(svc.budget_price) : Number(svc.unit_price || 0);
        let unit_price_max = useBudget
          ? (svc.budget_price_max != null ? Number(svc.budget_price_max) : Number(svc.budget_price))
          : (svc.unit_price_max != null ? Number(svc.unit_price_max) : Number(svc.unit_price || 0));

        // Step 2: apply a Small/Large override on top of that tier price, if
        // this item offers size pricing and the customer didn't pick Medium.
        // Each size override is itself per-tier (a Budget-Friendly item can
        // have different Small/Large prices than its Premium counterpart) --
        // if the specific size+tier price wasn't set, it quietly falls back
        // to the Medium price for that same tier.
        if (svc.has_size_pricing && size !== 'medium') {
          const sizePriceField = size === 'small' ? (useBudget ? 'small_budget_price' : 'small_price') : (useBudget ? 'large_budget_price' : 'large_price');
          const sizePriceMaxField = size === 'small' ? (useBudget ? 'small_budget_price_max' : 'small_price_max') : (useBudget ? 'large_budget_price_max' : 'large_price_max');
          if (svc[sizePriceField] != null) {
            unit_price = Number(svc[sizePriceField]);
            unit_price_max = svc[sizePriceMaxField] != null ? Number(svc[sizePriceMaxField]) : unit_price;
          }
        }

        return {
          ...svc,
          unit_price,
          unit_price_max,
          quantity: match ? match.quantity : 1,
          detail: match ? match.detail : '',
          tier,
          size,
        };
      });
      totalMin = selectedServices.reduce((s, i) => s + Number(i.unit_price || 0) * i.quantity, 0);
      totalMax = selectedServices.reduce((s, i) => s + Number(i.unit_price_max || i.unit_price || 0) * i.quantity, 0);
    }
    const isRangeTotal = totalMax > totalMin;
    const totalDisplay = isRangeTotal ? `${currency(totalMin)}–${currency(totalMax)}` : currency(totalMin);

    function priceDisplay(s: any) {
      return s.unit_price_max && s.unit_price_max > s.unit_price ? `${currency(s.unit_price)}–${currency(s.unit_price_max)}` : currency(s.unit_price);
    }

    function tierSuffix(s: any) {
      return s.tier === 'budget' ? ' [Budget-Friendly]' : '';
    }

    function sizeLabel(s: any) {
      return s.size === 'small' ? 'Small yard' : s.size === 'large' ? 'Large yard' : 'Medium yard';
    }

    function sizeSuffix(s: any) {
      return s.has_size_pricing && s.size !== 'medium' ? ` [${sizeLabel(s)}]` : '';
    }

    function lineDisplay(s: any) {
      const qtyLabel = s.quantity !== 1 ? ` x${s.quantity}` : '';
      const lineMin = s.unit_price * s.quantity;
      const lineMax = (s.unit_price_max || s.unit_price) * s.quantity;
      const lineTotal = lineMax > lineMin ? `${currency(lineMin)}–${currency(lineMax)}` : currency(lineMin);
      const detailNote = s.detail ? ` [${s.detail}]` : '';
      return `${s.description}${qtyLabel}${detailNote}${tierSuffix(s)}${sizeSuffix(s)} (${priceDisplay(s)} each) — ${lineTotal}`;
    }

    // Every submission becomes a Lead for Justen to review. When services
    // were selected, their resolved pricing is ALSO saved as a real
    // Estimate (quotes + quote_items) linked to this Lead via lead_id, so
    // it shows up directly in the Estimates tab -- customer_id stays null
    // until Justen converts the Lead to a Customer, at which point the app
    // re-points this same estimate at the new Customer automatically.
    const leadNotesParts: string[] = [];
    if (notes) leadNotesParts.push(notes);
    if (referrerCustomer) leadNotesParts.push(`Referral code: ${referrerCode} (${referrerCustomer.name})`);
    else if (referrerName) leadNotesParts.push(`Referral from: ${referrerName}`);
    if (requestedDate || requestedTimeWindow) leadNotesParts.push(`Requested estimate visit: ${[requestedDate, requestedTimeWindow].filter(Boolean).join(' · ') || 'date not specified'} (pending confirmation)`);
    if (selectedServices.length) {
      leadNotesParts.push('Selected services:\n' + selectedServices.map((s) => `- ${lineDisplay(s)}`).join('\n'));
      leadNotesParts.push(`Estimated total: ${totalDisplay}`);
    }

    const { data: newLead, error: leadError } = await supabase
      .from('leads')
      .insert({
        name,
        phone,
        email: email || null,
        address,
        notes: leadNotesParts.join('\n\n') || null,
        source: referrerCustomer ? `Referral: ${referrerCustomer.name}` : referrerName ? `Referral: ${referrerName}` : 'Website form',
        status: 'new',
      })
      .select()
      .single();
    if (leadError) throw leadError;
    if (referrerCustomer) {
      const { error: referralError } = await supabase.from('referrals').insert({
        referrer_customer_id: referrerCustomer.id,
        referred_lead_id: newLead.id,
        reward_amount_cents: 5000,
      });
      if (referralError) console.error('Referral record could not be created.');
    }

    let createdQuote: any = null;
    if (selectedServices.length) {
      const number = await generateQuoteNumber();
      const publicToken = crypto.randomUUID();
      const { data: quoteRow, error: quoteError } = await supabase
        .from('quotes')
        .insert({
          lead_id: newLead.id,
          customer_id: null,
          title: `${name} — Website estimate request`,
          status: 'sent',
          number,
          tax_rate: 0,
          notes: notes || null,
          public_token: publicToken,
        })
        .select()
        .single();
      if (!quoteError && quoteRow) {
        const itemRows = selectedServices.map((s, index) => ({
          quote_id: quoteRow.id,
          description: `${s.description}${tierSuffix(s)}${sizeSuffix(s)}${s.detail ? ` [${s.detail}]` : ''}`,
          quantity: s.quantity,
          unit_price: s.unit_price,
          sort_order: index,
          notes: s.unit_price_max && s.unit_price_max > s.unit_price ? `Range up to ${currency(s.unit_price_max)} each` : null,
        }));
        if (itemRows.length) await supabase.from('quote_items').insert(itemRows);
        createdQuote = quoteRow;
      } else if (quoteError) {
        console.error('Estimate creation failed (Lead was still saved):', quoteError.message);
      }
    }

    // Photos the visitor attached on the form (already shrunk to JPEG by the
    // page). Up to 6; anything that isn't a real JPEG or is too big is skipped.
    // They are saved in the "attachments" storage bucket and listed in the
    // lead_photos table so they show on the Lead in the app. A photo problem
    // never blocks the submission.
    try {
      const rawPhotos = Array.isArray(body.photos) ? body.photos.slice(0, 6) : [];
      const photoRows: any[] = [];
      for (let i = 0; i < rawPhotos.length; i++) {
        const p = rawPhotos[i];
        if (!p || typeof p.data !== 'string') continue;
        const b64 = p.data.replace(/^data:image\/[a-z]+;base64,/i, '');
        if (b64.length > 1800000) continue; // about 1.3 MB after decoding
        let bytes: Uint8Array;
        try {
          bytes = decodeBase64(b64);
        } catch (_e) {
          continue;
        }
        if (!(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) continue; // must be a JPEG
        const path = `lead-photos/${newLead.id}/${Date.now()}-${i + 1}.jpg`;
        const { error: upError } = await supabase.storage.from('attachments').upload(path, bytes, { contentType: 'image/jpeg' });
        if (upError) continue;
        const { data: pub } = supabase.storage.from('attachments').getPublicUrl(path);
        photoRows.push({ lead_id: newLead.id, file_url: pub.publicUrl, name: `Photo ${photoRows.length + 1}.jpg`, size_bytes: bytes.length });
      }
      if (photoRows.length) {
        const { error: rowsError } = await supabase.from('lead_photos').insert(photoRows);
        if (!rowsError) {
          const photoNote = `Customer attached ${photoRows.length} photo${photoRows.length === 1 ? '' : 's'} (see Photos below).`;
          await supabase.from('leads').update({ notes: newLead.notes ? `${newLead.notes}\n\n${photoNote}` : photoNote }).eq('id', newLead.id);
        }
      }
    } catch (photoErr) {
      console.error('Photo upload failed (Lead was still saved):', photoErr && photoErr.message ? photoErr.message : photoErr);
    }

    // If they gave us an email, send an automatic preliminary price
    // breakdown right away -- no waiting on a callback. Includes an
    // "Accept This Estimate" button when a real Estimate was created.
    if (email && selectedServices.length) {
      try {
        const rows = selectedServices
          .map((s) => {
            const lineMin = s.unit_price * s.quantity;
            const lineMax = (s.unit_price_max || s.unit_price) * s.quantity;
            const lineTotal = lineMax > lineMin ? `${currency(lineMin)}–${currency(lineMax)}` : currency(lineMin);
            // Budget-Friendly gets its OWN description (budget_notes) -- it
            // never falls back to the standard/Premium notes text, even if
            // budget_notes is blank, since the two tiers can be different
            // enough jobs that reusing the Premium description would be
            // misleading.
            const descriptionText = s.tier === 'budget' ? s.budget_notes : s.notes;
            const notesHtml = descriptionText ? `<div style="font-size:12px;color:#A9AC9E;margin-top:2px;">${escapeHtml(descriptionText)}</div>` : '';
            const detailHtml = s.detail ? `<div style="font-size:12px;color:#A9AC9E;margin-top:2px;">${escapeHtml(s.detail)}</div>` : '';
            const tierHtml = s.tier === 'budget' ? ' <span style="font-size:11px;color:#8FDB74;">(Budget-Friendly)</span>' : '';
            const sizeHtml = s.has_size_pricing && s.size !== 'medium' ? ` <span style="font-size:11px;color:#8FDB74;">(${sizeLabel(s)})</span>` : '';
            return `<tr><td style="padding:6px;">${escapeHtml(s.description)}${tierHtml}${sizeHtml}${notesHtml}${detailHtml}</td><td style="padding:6px;text-align:center;">${s.quantity}</td><td style="padding:6px;text-align:right;">${lineTotal}</td></tr>`;
          })
          .join('');
        const acceptButtonHtml = createdQuote
          ? `
          <div style="text-align:center;margin:22px 0;">
            <a href="${FUNCTION_URL}?accept=${createdQuote.public_token}" style="display:inline-block;background:#5FBF3E;color:#fff;text-decoration:none;font-weight:700;padding:13px 24px;border-radius:8px;">Accept This Estimate</a>
          </div>
          <p style="text-align:center;font-size:12px;color:#A9AC9E;margin-top:-12px;">Ready to move forward? Tap above and we'll get you scheduled.</p>
        `
          : '';
        const bodyHtml = `
          <p>Hi ${escapeHtml(name)}, thanks for reaching out! Here's a preliminary estimate based on what you selected:</p>
          <table style="width:100%;border-collapse:collapse;font-size:14px;">
            <thead><tr style="background:#5FBF3E;"><th style="padding:6px;text-align:left;color:#fff;font-weight:700;">Service</th><th style="padding:6px;color:#fff;font-weight:700;">Qty</th><th style="padding:6px;text-align:right;color:#fff;font-weight:700;">Price</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
          <div style="margin-top:12px;font-size:16px;font-weight:700;">Estimated total: ${totalDisplay}</div>
          ${acceptButtonHtml}
          <p style="margin-top:16px;font-size:13px;color:#C4C4BC;">
            This is a preliminary estimate based on standard pricing -- actual
            pricing may vary once we've seen the site. Questions in the
            meantime? Call/text 509-866-6388.
          </p>
        `;
        if (QUEUE_WEB_ESTIMATE_EMAIL) {
          await queueMail({ kind: 'web-estimate', to: email, toName: name, subject: 'Your preliminary estimate from EcoHaven Solutions', html: wrapEmail("Here's your estimate", bodyHtml), quote_id: createdQuote ? createdQuote.id : null });
        } else {
          await sendMail(email, 'Your preliminary estimate from EcoHaven Solutions', wrapEmail("Here's your estimate", bodyHtml));
        }
      } catch (err) {
        // Don't fail the whole submission just because the email hiccuped --
        // the Lead/Estimate are already saved either way.
      }
    }

    return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 500, headers: corsHeaders });
  }
});