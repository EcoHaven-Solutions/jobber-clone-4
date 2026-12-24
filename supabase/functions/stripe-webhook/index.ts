// Supabase Edge Function: stripe-webhook
// Create a NEW function named exactly:  stripe-webhook   (Edge Functions -> Deploy a new function -> Via Editor)
// IMPORTANT: turn OFF "Enforce JWT verification" for it (Stripe can't send a login token).
//
// What it does (Stripe tells this function when money moves):
//   1. A customer pays an invoice through a Pay now link  -> the invoice is marked PAID.
//   2. An automatic card charge succeeds                   -> the invoice is marked PAID.
//   3. A customer finishes the "save my card" page         -> the card is saved on their customer record.
//   4. An automatic charge fails                           -> the invoice shows the reason.
// You get a short email from yourself for each of these.
//
// Secrets needed (Edge Functions -> Manage secrets):
//   STRIPE_RESTRICTED_KEY  (already there)
//   STRIPE_WEBHOOK_SECRET  (the whsec_... value Stripe shows when you create the webhook)
//   GMAIL_USER, GMAIL_APP_PASSWORD (already there)

import { createClient } from 'jsr:@supabase/supabase-js@2';
import { SMTPClient } from 'https://deno.land/x/denomailer@1.6.0/mod.ts';

const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

function escapeHtml(str: string) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function money(n: number) {
  return `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function safeSubject(s: string) {
  return String(s || '')
    .replace(/[–—]/g, '-')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 70);
}

// Short plain email to yourself. Never lets an email problem break the webhook.
async function notifyOwner(subject: string, message: string) {
  try {
    const gmailUser = Deno.env.get('GMAIL_USER');
    const gmailAppPassword = Deno.env.get('GMAIL_APP_PASSWORD');
    if (!gmailUser || !gmailAppPassword) return;
    const client = new SMTPClient({
      connection: { hostname: 'smtp.gmail.com', port: 465, tls: true, auth: { username: gmailUser, password: gmailAppPassword } },
    });
    const html = `<div style="font-family:Helvetica,Arial,sans-serif;font-size:15px;">${escapeHtml(message)}</div>`;
    await client.send({ from: `EcoHaven Solutions LLC <${gmailUser}>`, to: gmailUser, subject: safeSubject(subject), content: message, html });
    await client.close();
  } catch (_e) {
    // ignore
  }
}

async function stripeGet(path: string) {
  const key = Deno.env.get('STRIPE_RESTRICTED_KEY')!;
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    headers: { Authorization: `Basic ${btoa(`${key}:`)}` },
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || 'Stripe request failed');
  return data;
}

// ---- Verify the message really came from Stripe ----
function toHex(buf: ArrayBuffer) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
async function verifySignature(raw: string, header: string, secret: string) {
  const parts = header.split(',').map((p) => p.trim().split('='));
  const t = parts.find((p) => p[0] === 't')?.[1];
  const sigs = parts.filter((p) => p[0] === 'v1').map((p) => p[1]);
  if (!t || !sigs.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false; // older than 5 minutes
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const expected = toHex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${raw}`)));
  return sigs.some((s) => safeEqual(s, expected));
}

// Invoice total in dollars. Discounts are line items with a NEGATIVE price,
// so a plain sum is already "subtotal minus discount"; tax is charged on that.
async function invoiceTotal(invoice: any) {
  const { data: items } = await supabase.from('invoice_items').select('*').eq('invoice_id', invoice.id);
  const net = (items || []).reduce((s: number, i: any) => s + i.quantity * i.unit_price, 0);
  return net * (1 + (invoice.tax_rate || 0) / 100);
}

async function markInvoicePaid(invoiceId: number, amountCents: number, how: string) {
  const { data: invoice } = await supabase.from('invoices').select('*, customers(name)').eq('id', invoiceId).maybeSingle();
  if (!invoice || invoice.status === 'paid') return;

  const total = await invoiceTotal(invoice);
  const paid = amountCents / 100;
  const label = `I-${invoice.number} (${invoice.customers?.name || 'customer'})`;

  // Safety: if somebody paid an OLD payment link after the invoice was edited
  // upward, don't silently call it fully paid.
  if (paid + 0.01 < total) {
    const note = `Stripe received ${money(paid)} but the invoice total is ${money(total)}. Not marked paid automatically - please check.`;
    await supabase.from('invoices').update({ stripe_note: note }).eq('id', invoiceId);
    await notifyOwner(`Check payment - invoice ${invoice.number}`, `${label}: ${note}`);
    return;
  }

  const { data: updated } = await supabase
    .from('invoices')
    .update({ status: 'paid', charge_on: null, charge_error: null, stripe_note: null })
    .eq('id', invoiceId)
    .neq('status', 'paid')
    .select('id');
  if (updated && updated.length) {
    await notifyOwner(`Paid: invoice ${invoice.number} - ${money(paid)}`, `Invoice ${label} was paid ${money(paid)} (${how}). It is now marked Paid in the app.`);
  }
}

async function handleSessionPaid(session: any) {
  let invoiceId = Number(session.metadata?.invoice_id) || 0;

  // Older payment links (made before this update) have no invoice tag, so
  // find the invoice by the Stripe price the link was created with.
  if (!invoiceId) {
    const li = await stripeGet(`checkout/sessions/${session.id}/line_items?limit=1`);
    const priceId = li.data?.[0]?.price?.id;
    if (priceId) {
      const { data: found } = await supabase.from('invoices').select('id').eq('stripe_price_id', priceId).order('created_at', { ascending: false }).limit(1);
      if (found && found.length) invoiceId = found[0].id;
    }
  }
  if (!invoiceId) return; // not an invoice payment this app knows about
  await markInvoicePaid(invoiceId, session.amount_total || 0, 'Pay now link');
}

async function handleCardSaved(session: any) {
  const customerId = Number(session.metadata?.customer_id) || 0;
  if (!customerId || !session.setup_intent) return;
  const si = await stripeGet(`setup_intents/${session.setup_intent}?expand[]=payment_method`);
  const pm = si.payment_method;
  if (!pm || typeof pm !== 'object') return;
  await supabase
    .from('customers')
    .update({
      stripe_customer_id: session.customer,
      stripe_payment_method_id: pm.id,
      card_brand: pm.card?.brand || null,
      card_last4: pm.card?.last4 || null,
      autopay_authorized_at: new Date().toISOString(),
    })
    .eq('id', customerId);
  const { data: customer } = await supabase.from('customers').select('name').eq('id', customerId).maybeSingle();
  await notifyOwner(`Card saved - ${customer?.name || 'customer'}`, `${customer?.name || 'A customer'} saved a ${pm.card?.brand || 'card'} ending ${pm.card?.last4 || '????'} for automatic payments.`);
}

async function handleEvent(event: any) {
  const obj = event.data.object;
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      if (obj.mode === 'setup') {
        if (event.type === 'checkout.session.completed') await handleCardSaved(obj);
      } else if (obj.mode === 'payment' && obj.payment_status === 'paid') {
        await handleSessionPaid(obj);
      }
      break;
    case 'payment_intent.succeeded': {
      const invoiceId = Number(obj.metadata?.invoice_id) || 0;
      if (invoiceId) await markInvoicePaid(invoiceId, obj.amount_received || obj.amount || 0, 'card');
      break;
    }
    case 'payment_intent.payment_failed': {
      const invoiceId = Number(obj.metadata?.invoice_id) || 0;
      if (invoiceId) {
        const reason = obj.last_payment_error?.message || 'Payment failed';
        await supabase.from('invoices').update({ charge_error: reason }).eq('id', invoiceId).neq('status', 'paid');
      }
      break;
    }
    default:
      break;
  }
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('stripe-webhook is running', { status: 200 });

  const raw = await req.text();
  // Tolerate stray spaces/quotes if the secret was pasted with them.
  const secret = (Deno.env.get('STRIPE_WEBHOOK_SECRET') || '').trim().replace(/^["']|["']$/g, '');
  const signature = req.headers.get('stripe-signature') || '';
  if (!secret) {
    return new Response('Bad signature: STRIPE_WEBHOOK_SECRET is not set in Supabase secrets', { status: 400 });
  }
  if (!secret.startsWith('whsec_')) {
    return new Response('Bad signature: STRIPE_WEBHOOK_SECRET should start with whsec_', { status: 400 });
  }
  if (!(await verifySignature(raw, signature, secret))) {
    return new Response('Bad signature: STRIPE_WEBHOOK_SECRET does not match this Stripe destination', { status: 400 });
  }

  try {
    await handleEvent(JSON.parse(raw));
  } catch (err) {
    console.error('stripe-webhook error:', err && err.message ? err.message : err);
    return new Response('Error', { status: 500 }); // Stripe will retry
  }
  return new Response('ok', { status: 200 });
});
