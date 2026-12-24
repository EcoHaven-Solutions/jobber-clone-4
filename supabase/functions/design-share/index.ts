// Supabase Edge Function: design-share
// Paste into Supabase Dashboard -> Edge Functions -> Deploy a new function
// (name it exactly: design-share) -> replace all code -> Deploy.
// IMPORTANT: turn "Enforce JWT verification" OFF for this function. It is
// called by customers who are not logged in, using a private link.
// Secrets it uses (all optional except the Gmail pair, which you already have):
//   GMAIL_USER, GMAIL_APP_PASSWORD   -> emails to you and a confirmation to the customer
//   STRIPE_SECRET_KEY                -> lets it create the deposit payment link automatically
// Needs the table from DESIGN-SHARE-SETUP.txt (step 1).

import { createClient } from 'jsr:@supabase/supabase-js@2';
import { SMTPClient } from 'https://deno.land/x/denomailer@1.6.0/mod.ts';

const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const SITE_PAGE = 'https://ecohaven-solutions.github.io/jobber-clone-4/quote-page/design.html';
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const money = (n: number) => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function sendMail(to: string, subject: string, html: string) {
  const user = Deno.env.get('GMAIL_USER'), pass = Deno.env.get('GMAIL_APP_PASSWORD');
  if (!user || !pass) return;
  const client = new SMTPClient({ connection: { hostname: 'smtp.gmail.com', port: 465, tls: true, auth: { username: user, password: pass } } });
  try {
    await client.send({ from: `EcoHaven Solutions LLC <${user}>`, to, subject, content: 'This email needs an HTML-capable viewer.', html });
  } finally { await client.close(); }
}
function wrap(heading: string, body: string) {
  return `<div style="max-width:580px;margin:0 auto;font-family:Helvetica,Arial,sans-serif;color:#222;border:1px solid #ddd;border-radius:10px;overflow:hidden">
    <div style="background:#3E7C98;color:#fff;padding:18px 22px;font-size:17px;font-weight:700">EcoHaven Solutions LLC</div>
    <div style="padding:22px"><h2 style="margin:0 0 12px;font-size:20px">${esc(heading)}</h2>${body}</div>
    <div style="background:#f3f3f1;padding:12px;text-align:center;font-size:12px;color:#555">Call/Text 509-866-6388 &middot; ecohavenpro.com</div></div>`;
}

// Stripe Payment Link for the deposit (same call pattern the app's invoices use).
async function createDepositLink(amount: number, title: string, shareId: number, token: string): Promise<string | null> {
  const key = Deno.env.get('STRIPE_SECRET_KEY') || Deno.env.get('STRIPE_API_KEY') || Deno.env.get('STRIPE_KEY');
  if (!key || !(amount > 0)) return null;
  const post = async (path: string, params: Record<string, string>) => {
    const r = await fetch(`https://api.stripe.com/v1/${path}`, {
      method: 'POST',
      headers: { Authorization: `Basic ${btoa(key + ':')}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d?.error?.message || `Stripe error ${r.status}`);
    return d;
  };
  const product = await post('products', { name: `Deposit: ${title}`.slice(0, 120) });
  const price = await post('prices', { product: product.id, unit_amount: String(Math.round(amount * 100)), currency: 'usd' });
  const link = await post('payment_links', {
    'line_items[0][price]': price.id,
    'line_items[0][quantity]': '1',
    'metadata[design_share_id]': String(shareId),
    'after_completion[type]': 'redirect',
    'after_completion[redirect][url]': `${SITE_PAGE}?t=${encodeURIComponent(token)}&paid=1`,
  });
  return link.url as string;
}

function publicShape(row: any) {
  const p = row.payload || {};
  return {
    ok: true,
    title: row.title || p.title, customerName: row.customer_name || p.customerName, message: p.message || '',
    images: p.images || [], mockups: p.mockups || [], plants: p.plants || [], scene: p.scene || null, tiers: p.tiers || [],
    deposit: p.deposit || { enabled: false, percent: 0 },
    status: row.status, approvedTier: row.approved_tier, approvedName: row.approved_name, approvedAt: row.approved_at,
    depositUrl: row.deposit_url || null, depositAmount: row.deposit_amount || null,
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const url = new URL(req.url);
    if (req.method === 'GET') {
      const token = (url.searchParams.get('view') || '').trim();
      if (!token || token.length < 16) return json({ ok: false, error: 'not_found' }, 404);
      const { data: row } = await supabase.from('design_shares').select('*').eq('token', token).maybeSingle();
      if (!row) return json({ ok: false, error: 'not_found' }, 404);
      await supabase.from('design_shares').update({
        view_count: (row.view_count || 0) + 1, last_viewed_at: new Date().toISOString(),
        first_viewed_at: row.first_viewed_at || new Date().toISOString(),
        status: row.status === 'sent' ? 'viewed' : row.status,
      }).eq('id', row.id);
      return json(publicShape(row));
    }
    if (req.method !== 'POST') return json({ ok: false, error: 'bad_method' }, 405);

    const body = await req.json().catch(() => ({}));
    const token = String(body.token || '').trim();
    if (!token || token.length < 16) return json({ ok: false, error: 'not_found' }, 404);
    const { data: row } = await supabase.from('design_shares').select('*').eq('token', token).maybeSingle();
    if (!row) return json({ ok: false, error: 'not_found' }, 404);
    const owner = Deno.env.get('GMAIL_USER');

    if (body.action === 'message') {
      const name = String(body.name || '').slice(0, 120), msg = String(body.message || '').slice(0, 3000);
      if (!msg.trim()) return json({ ok: false, error: 'empty' }, 400);
      if (owner) await sendMail(owner, `Question about "${row.title || 'design'}" from ${name || row.customer_name || 'a customer'}`,
        wrap('A customer sent a message', `<p><strong>${esc(name || row.customer_name || 'Customer')}</strong> wrote about <em>${esc(row.title || 'their design')}</em>:</p><p style="white-space:pre-wrap">${esc(msg)}</p>`)).catch(() => {});
      return json({ ok: true });
    }

    if (body.action === 'approve') {
      const tiers: any[] = (row.payload && row.payload.tiers) || [];
      const tier = tiers.find((t) => t.key === body.tier);
      if (!tier) return json({ ok: false, error: 'bad_tier' }, 400);
      const name = String(body.name || '').trim().slice(0, 120);
      if (!name) return json({ ok: false, error: 'name_required' }, 400);
      if (row.status === 'approved') return json(Object.assign(publicShape(row), { already: true }));
      const dep = (row.payload && row.payload.deposit) || { enabled: false, percent: 0 };
      const depositAmount = dep.enabled ? Math.round(Number(tier.price) * Number(dep.percent) ) / 100 : 0;
      let depositUrl: string | null = null, stripeNote = '';
      if (depositAmount > 0) {
        try { depositUrl = await createDepositLink(depositAmount, `${row.title || 'Landscape design'} (${tier.name})`, row.id, token); }
        catch (e) { stripeNote = String((e as Error).message || e); }
      }
      const note = String(body.note || '').slice(0, 2000);
      await supabase.from('design_shares').update({
        status: 'approved', approved_tier: tier.key, approved_name: name, approved_note: note || null, approved_at: new Date().toISOString(),
        deposit_amount: depositAmount || null, deposit_url: depositUrl, updated_at: new Date().toISOString(),
      }).eq('id', row.id);

      const depLine = depositUrl ? `<p>Deposit link (${money(depositAmount)}): <a href="${esc(depositUrl)}">${esc(depositUrl)}</a></p>`
        : depositAmount > 0 ? `<p>A ${money(depositAmount)} deposit applies. ${stripeNote ? 'The automatic payment link could not be created (' + esc(stripeNote) + '), so' : 'Stripe is not connected to this function, so'} send them a deposit invoice from the app.</p>` : '';
      try {
        if (owner) await sendMail(owner, `Design approved: ${name} chose ${tier.name} (${money(tier.price)})`,
          wrap('A design was approved', `<p><strong>${esc(name)}</strong> approved <strong>${esc(tier.name)}</strong> (${money(tier.price)}) for <em>${esc(row.title || 'the design')}</em>.</p>${note ? `<p>Their note:</p><p style="white-space:pre-wrap">${esc(note)}</p>` : ''}${depLine}<p>Open the design in the app to see the full presentation.</p>`));
        if (row.customer_email) await sendMail(row.customer_email, 'Thanks. We received your approval',
          wrap('Thank you, ' + name.split(' ')[0] + '!', `<p>We got your approval of <strong>${esc(tier.name)}</strong> (${money(tier.price)}) for <em>${esc(row.title || 'your design')}</em>. We will be in touch shortly to get you on the schedule.</p>${depositUrl ? `<p>To hold your spot, you can pay the ${money(depositAmount)} deposit here:</p><p><a href="${esc(depositUrl)}" style="background:#3E8E41;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:700">Pay deposit</a></p>` : ''}<p>Questions? Call or text 509-866-6388.</p>`));
      } catch (_e) { /* never fail the approval because an email hiccuped */ }
      const { data: fresh } = await supabase.from('design_shares').select('*').eq('id', row.id).maybeSingle();
      return json(publicShape(fresh || row));
    }
    return json({ ok: false, error: 'bad_action' }, 400);
  } catch (e) {
    return json({ ok: false, error: 'server_error', detail: String((e as Error).message || e) }, 500);
  }
});
