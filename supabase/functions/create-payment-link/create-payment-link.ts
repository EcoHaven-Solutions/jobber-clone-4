// Supabase Edge Function: create-payment-link
// Paste into Supabase Dashboard -> Edge Functions -> create-payment-link -> Code, then Deploy.
// Secrets needed: STRIPE_RESTRICTED_KEY (the rk_live_... key, NOT your main secret key)
//
// CHANGE (latest): after paying, the customer lands back on their invoice page
// (quote-page/view.html), which thanks them and asks for a review.
// CHANGE: every payment link is now tagged with the invoice id, so the
// stripe-webhook function can mark the right invoice PAID when the customer pays.

import { createClient } from 'jsr:@supabase/supabase-js@2';

const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

// Only someone signed in to the app may use this function (public sign-up is
// off, so that means you and your team). The public app key alone is not enough.
async function isSignedIn(req: Request) {
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return false;
  const { data, error } = await supabase.auth.getUser(token);
  return !error && !!data?.user;
}

// CORS: without this, browsers block the request before it ever reaches
// this function -- required for calling from the phone app's website.
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};


async function stripePost(path: string, params: Record<string, string>) {
  const key = Deno.env.get('STRIPE_RESTRICTED_KEY')!;
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${btoa(`${key}:`)}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(params).toString(),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || 'Stripe request failed');
  return data;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }
  if (!(await isSignedIn(req))) {
    return new Response(JSON.stringify({ ok: false, error: 'Please sign in to the app first.' }), { status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
  }
  try {
    const { invoiceId } = await req.json();

    const { data: invoice } = await supabase.from('invoices').select('*').eq('id', invoiceId).single();
    if (!invoice) return new Response(JSON.stringify({ ok: false, error: 'Invoice not found' }), { status: 404, headers: corsHeaders });
    const { data: items } = await supabase.from('invoice_items').select('*').eq('invoice_id', invoiceId);
    const subtotal = (items || []).reduce((s: number, i: any) => s + i.quantity * i.unit_price, 0);
    const total = subtotal * (1 + (invoice.tax_rate || 0) / 100);
    if (total <= 0) return new Response(JSON.stringify({ ok: false, error: 'Invoice total must be greater than $0' }), { status: 400, headers: corsHeaders });

    const product = await stripePost('products', { name: `Invoice I-${invoice.number}: ${invoice.title}` });
    const price = await stripePost('prices', {
      product: product.id,
      unit_amount: String(Math.round(total * 100)),
      currency: 'usd',
    });
    const linkParams: Record<string, string> = {
      'line_items[0][price]': price.id,
      'line_items[0][quantity]': '1',
      'metadata[invoice_id]': String(invoiceId),
      'payment_intent_data[metadata][invoice_id]': String(invoiceId),
    };
    // Send the customer back to their invoice page after paying (needs add_invoice_token.sql).
    if (invoice.public_token) {
      linkParams['after_completion[type]'] = 'redirect';
      linkParams['after_completion[redirect][url]'] =
        `https://ecohaven-solutions.github.io/jobber-clone-4/quote-page/view.html?t=${invoice.public_token}&paid=1`;
    }
    const link = await stripePost('payment_links', linkParams);

    await supabase.from('invoices').update({ payment_link_url: link.url, stripe_price_id: price.id }).eq('id', invoiceId);

    return new Response(JSON.stringify({ ok: true, url: link.url }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 500, headers: corsHeaders });
  }
});
