// Supabase Edge Function: send-announcement
// Paste into Supabase Dashboard -> Edge Functions -> Deploy a new function -> Via Editor.
// Sends ONE email with all recipients in BCC, so no customer ever sees
// another customer's email address. Used for things like "spring startup
// season is here -- reply or call to schedule" announcements.
// Secrets needed: same as send-notification (GMAIL_USER, GMAIL_APP_PASSWORD).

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

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function escapeHtml(str: string) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function wrapEmail(heading: string, bodyHtml: string) {
  const html = `
    <div style="max-width:580px;margin:0 auto;font-family:Helvetica,Arial,sans-serif;color:#F5F5F0;background:#3A3A38;border-radius:12px;overflow:hidden;border:1px solid #5A5A55;">
      <div style="background:#3E7C98;padding:24px;text-align:center;color:#fff;">
        <div style="font-size:18px;font-weight:700;">EcoHaven Solutions LLC</div>
        <div style="font-size:12px;color:#CFE4EE;">SPRINKLER INSTALLS &middot; REPAIRS &middot; UPGRADES</div>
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

async function sendMail(bccList: string[], subject: string, html: string) {
  const gmailUser = Deno.env.get('GMAIL_USER');
  const gmailAppPassword = Deno.env.get('GMAIL_APP_PASSWORD');
  if (!gmailUser || !gmailAppPassword) throw new Error('Gmail credentials not configured.');

  const client = new SMTPClient({
    connection: { hostname: 'smtp.gmail.com', port: 465, tls: true, auth: { username: gmailUser, password: gmailAppPassword } },
  });

  // "to" is the business's own address; every real recipient is in bcc,
  // so nobody on the list can see anyone else's email address.
  await client.send({
    from: `EcoHaven Solutions LLC <${gmailUser}>`,
    to: gmailUser,
    bcc: bccList,
    subject,
    content: 'This email requires an HTML-capable viewer.',
    html,
  });
  await client.close();
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });
  if (!(await isSignedIn(req))) {
    return new Response(JSON.stringify({ ok: false, error: 'Please sign in to the app first.' }), { status: 401, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
  }

  try {
    const { subject, heading, message, customerIds } = await req.json();

    if (!subject || !message || !customerIds?.length) {
      return new Response(JSON.stringify({ ok: false, error: 'Missing subject, message, or recipients.' }), { status: 400, headers: corsHeaders });
    }

    // Respect each customer's mass-comms opt-out flag even if the caller
    // somehow included them -- this is a hard rule, not just a UI filter.
    const { data: customers } = await supabase
      .from('customers')
      .select('email, exclude_from_mass_comms')
      .in('id', customerIds)
      .not('email', 'is', null);

    const bccList = (customers || [])
      .filter((c: any) => !c.exclude_from_mass_comms && c.email)
      .map((c: any) => c.email);

    if (bccList.length === 0) {
      return new Response(JSON.stringify({ ok: false, error: 'No eligible recipients (missing emails or all opted out).' }), { status: 400, headers: corsHeaders });
    }

    const bodyHtml = `<div>${message.split('\n').map((line: string) => `<p>${escapeHtml(line)}</p>`).join('')}</div>`;
    await sendMail(bccList, subject, wrapEmail(heading || subject, bodyHtml));

    return new Response(JSON.stringify({ ok: true, sentCount: bccList.length }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 500, headers: corsHeaders });
  }
});
