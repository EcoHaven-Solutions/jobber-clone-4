// Supabase Edge Function: send-sms
// Paste into Supabase Dashboard -> Edge Functions -> Deploy a new function -> Via Editor.
// Secrets needed: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER
//
// CHANGE: the text now includes each item's notes/details and the
// estimate's overall notes (both were silently dropped before). The
// "Reply YES to accept" line stays as plain text, same as before -- no
// clickable Accept link/button in the text message itself (that's what
// the emailed estimate is for; see send-notification.ts). Worth knowing:
// nothing here actually reads incoming text replies, so a customer
// replying YES/ACCEPT doesn't automatically flip anything -- it just
// arrives as a normal text for Justen to see and follow up on manually.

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


function normalizePhone(phone: string) {
  const digits = (phone || '').replace(/\D/g, '');
  if (!digits) return null;
  if (phone.trim().startsWith('+')) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return `+${digits}`;
}

function currency(n: number) {
  return `$${Number(n || 0).toFixed(2)}`;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }
  if (!(await isSignedIn(req))) {
    return new Response(JSON.stringify({ ok: false, error: 'Please sign in to the app first.' }), { status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
  }
  try {
    const { quoteId } = await req.json();

    const { data: quote } = await supabase.from('quotes').select('*').eq('id', quoteId).single();
    if (!quote) return new Response(JSON.stringify({ ok: false, error: 'Estimate not found' }), { status: 404, headers: corsHeaders });
    const { data: customer } = await supabase.from('customers').select('*').eq('id', quote.customer_id).single();
    if (!customer?.phone) return new Response(JSON.stringify({ ok: false, error: 'No phone on file' }), { status: 400, headers: corsHeaders });
    const { data: items } = await supabase.from('quote_items').select('*').eq('quote_id', quoteId);

    const subtotal = (items || []).reduce((s: number, i: any) => s + i.quantity * i.unit_price, 0);
    const total = subtotal * (1 + (quote.tax_rate || 0) / 100);
    const itemsText = (items || [])
      .map((i: any) => `${i.description}${i.notes ? ` (${i.notes})` : ''} x${i.quantity}`)
      .join(', ');

    const body =
      `EcoHaven Solutions LLC — Estimate E-${quote.number}: ${quote.title}\n` +
      `${itemsText}\n` +
      (quote.notes ? `${quote.notes}\n` : '') +
      `Total: ${currency(total)}\n\n` +
      `Reply YES to accept, or call/text us with questions. — 509-866-6388`;

    const to = normalizePhone(customer.phone);
    const accountSid = Deno.env.get('TWILIO_ACCOUNT_SID')!;
    const authToken = Deno.env.get('TWILIO_AUTH_TOKEN')!;
    const fromNumber = Deno.env.get('TWILIO_PHONE_NUMBER')!;

    const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${btoa(`${accountSid}:${authToken}`)}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ To: to!, From: fromNumber, Body: body }).toString(),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || 'Twilio request failed');

    return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 500, headers: corsHeaders });
  }
});
