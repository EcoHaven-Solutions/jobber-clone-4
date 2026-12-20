import { createClient } from 'jsr:@supabase/supabase-js@2';

const env = (key: string) => Deno.env.get(key)?.trim() || '';
const db = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'));
const origin = 'https://ecohaven-solutions.github.io';
const headers = {
  'Access-Control-Allow-Origin': origin,
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
};

function reply(body: object, status = 200) {
  return new Response(JSON.stringify(body), { status, headers });
}

async function automationPaused() {
  const { data, error } = await db.from('settings').select('value').eq('key', 'scheduled_automations_paused').maybeSingle();
  if (error) return true;
  return String(data?.value || 'false') === 'true';
}

async function recordAutomationRun(automationKey: string, status: string, summary: Record<string, unknown> = {}, errorText: string | null = null) {
  try {
    const now = new Date().toISOString();
    const { error } = await db.from('automation_runs').insert({
      automation_key: automationKey, status, started_at: now, finished_at: now, summary, error: errorText,
    });
    if (error) console.error('Automation run log write failed:', error.code);
  } catch (_error) {
    console.error('Automation run log write failed');
  }
}

async function loggedAutomation(automationKey: string, run: () => Promise<Response>) {
  const response = await run();
  let summary: Record<string, unknown> = {};
  try { summary = await response.clone().json(); } catch (_error) { /* response may be empty */ }
  const failed = Number(summary.failed || 0);
  const deliveryUncertain = Number(summary.delivery_uncertain || 0);
  const unavailable = Array.isArray(summary.unavailable) && summary.unavailable.length > 0;
  const status = !response.ok ? 'failed' : (failed || deliveryUncertain || unavailable ? 'warning' : 'success');
  await recordAutomationRun(automationKey, status, summary, typeof summary.error === 'string' ? summary.error : null);
  return response;
}

const matching = /new (construction|build|home|residence|dwelling)|single[- ]family|subdivision|irrigation|sprinkler|landscap|xeriscap|vacant lot|building lot/i;
const text = (value: unknown, max = 300) => typeof value === 'string' ? value.trim().slice(0, max) : '';

function https(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid HTTPS endpoint.');
  return url;
}

async function getJson(url: string, init?: RequestInit) {
  const res = await fetch(https(url), { ...init, redirect: 'error', signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`Source returned HTTP ${res.status}.`);
  return await res.json();
}

function candidate(key: string, name: string, address: string, source: string, link: string, description: string) {
  if (!key || !name || !address) return [];
  return [{ discovery_key: key, name, address, source, status: 'new',
    notes: [description, link].filter(Boolean).join('\n') }];
}

type Candidate = ReturnType<typeof candidate>[number];

async function spokaneCityPermits(): Promise<Candidate[]> {
  const since = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const query = new URLSearchParams({
    where: `OpenDate >= DATE '${since}'`,
    outFields: 'SpokanePermitID,OpenDate,PermitTypeAlias,MapStatus,FullAddress2,DetailShortNotes',
    returnGeometry: 'false',
    resultRecordCount: '2000',
    orderByFields: 'OpenDate DESC',
    f: 'json',
  });
  const data = await getJson(`https://services.spokanegis.org/arcgis/rest/services/Public/MapSpokane_WM_Dynamic/MapServer/26/query?${query}`);
  if (!Array.isArray(data.features)) throw new Error('Unexpected Spokane permit map response.');
  if (data.exceededTransferLimit) throw new Error('Spokane permit query exceeded its result limit.');
  return data.features.flatMap((feature: { attributes?: Record<string, unknown> } | null) => {
    const row = feature?.attributes;
    if (!row) return [];
    const id = text(row.SpokanePermitID, 200);
    const address = text(row.FullAddress2, 500);
    const category = text(row.PermitTypeAlias, 300);
    const description = text(row.DetailShortNotes, 1500);
    if (!id || !address || !matching.test(`${category} ${description}`)) return [];
    const date = text(row.OpenDate, 80);
    return candidate(`spokanegis:${id}`, category || 'City permit', `${address}, Spokane, WA`,
      'Spokane City permit', 'https://my.spokanecity.org/opendata/gis/permits/',
      [description, date ? `Opened ${date}` : ''].filter(Boolean).join(' · '));
  });
}
async function permits(key: string): Promise<Candidate[]> {
  const since = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const cities = ['Spokane', 'Spokane Valley', 'Liberty Lake', 'Airway Heights', 'Cheney', 'Medical Lake', 'Deer Park', 'Mead'];
  const settled = await Promise.allSettled(cities.map((city) => getJson(
    `https://api.permit-stack.com/v1/permits/search?city=${encodeURIComponent(city)}&state=WA&date_after=${since}&per_page=50&page=1`,
    { headers: { 'X-API-Key': key } },
  )));
  const results: Candidate[] = [];
  const failures = settled.filter((result) => result.status === 'rejected').length;
  if (failures === cities.length) throw new Error('All Spokane-area permit searches failed.');
  for (const [index, result] of settled.entries()) {
    if (result.status !== 'fulfilled') continue;
    const city = cities[index];
    const data = result.value;
    if (!Array.isArray(data.results)) throw new Error(`Unexpected PermitStack response for ${city}.`);
    for (const row of data.results) {
      const id = text(row.id);
      const address = text(row.address_street);
      const category = text(row.category).toUpperCase();
      const description = text(row.description_raw, 2000) || text(row.description, 2000) || text(row.enrichment?.work_summary, 1000);
      const title = description || category.replaceAll('_', ' ');
      const normalizedCategory = category.replaceAll('_', ' ');
      const likelyLandscapingProject = ['NEW_CONSTRUCTION', 'FOUNDATION', 'ADDITION', 'GRADING', 'POOL'].includes(category);
      if (!id || !address || (!likelyLandscapingProject && !matching.test(`${title} ${normalizedCategory}`))) continue;
      if (!['FILED', 'ISSUED', 'IN_PROGRESS', 'FINAL'].includes(row.status)) continue;
      const ref = text(row.permit_number);
      results.push(...candidate(`permitstack:${id}`, title, `${address}, ${text(row.address_city) || city}, WA`,
        `${text(row.address_city) || city} permit`, 'https://permit-stack.com/', ref && `Permit ${ref}`));
    }
  }
  return results;
}

async function feed(url: string): Promise<Candidate[]> {
  const data = await getJson(url);
  if (!Array.isArray(data.leads)) throw new Error('Expected a leads array.');
  const kinds: Record<string, string> = { permit: 'Permit feed', new_build: 'Builder feed', listing: 'Listing feed' };
  const host = https(url).host;
  return data.leads.slice(0, 200).flatMap((row: Record<string, unknown> | null) => {
    if (!row) return [];
    const id = text(row.id, 200);
    const kind = text(row.kind).toLowerCase();
    const name = text(row.title);
    const description = text(row.description, 2000);
    if (!id || !Object.hasOwn(kinds, kind) || (kind !== 'new_build' && !matching.test(`${name} ${description}`))) return [];
    let link;
    try { link = https(text(row.url, 1500)).href; } catch { return []; }
    return candidate(`feed:${host}:${kind}:${id}`, name, text(row.address), kinds[kind], link, description);
  });
}

async function configure(body: Record<string, unknown>, config: Record<string, string>) {
  const permitKey = text(body.permitstack_api_key, 500);
  const feedUrl = text(body.lead_feed_url, 1500);
  if (feedUrl) {
    const parsed = https(feedUrl);
    if (parsed.search || parsed.hash) return reply({ error: 'Feed URL cannot contain query parameters or a fragment.' }, 400);
  }
  const setSecret = async (value: string, name: string) => {
    if (!value) return;
    const { error } = await db.rpc('ecohaven_set_lead_secret', { secret_value: value, secret_name: name });
    if (error) throw error;
  };
  await setSecret(permitKey, 'ecohaven_permitstack_key');
  await setSecret(feedUrl, 'ecohaven_lead_feed_url');
  return reply({ configured: [
    ...(permitKey || config.ecohaven_permitstack_key ? ['Spokane-area permits'] : []),
    ...(feedUrl || config.ecohaven_lead_feed_url ? ['Builder and listing feed'] : []),
  ] });
}

async function scan(config: Record<string, string>) {
  const sources: { name: string; run: () => Promise<Candidate[]> }[] = [];
  sources.push({ name: 'Spokane City permit map', run: spokaneCityPermits });
  const permitKey = config.ecohaven_permitstack_key || env('PERMITSTACK_API_KEY');
  if (permitKey) sources.push({ name: 'Spokane permits', run: () => permits(permitKey) });
  const feedUrl = config.ecohaven_lead_feed_url || env('LEAD_FEED_URL');
  if (feedUrl) sources.push({ name: 'Builder/listing feed', run: () => feed(feedUrl) });
  if (!sources.length) return reply({ error: 'Configure a permit key or lead feed first.' }, 503);
  const settled = await Promise.allSettled(sources.map((source) => source.run()));
  const rows = new Map<string, Candidate>();
  const unavailable = [];
  for (const [index, result] of settled.entries()) {
    if (result.status === 'fulfilled') {
      for (const lead of result.value) rows.set(lead.discovery_key, lead);
    } else unavailable.push(sources[index].name);
  }
  if (unavailable.length === sources.length) return reply({ error: `Unavailable: ${unavailable.join(', ')}.` }, 502);
  if (!rows.size) return reply({ added: 0, unavailable });
  const { data, error } = await db.from('leads').upsert([...rows.values()],
    { onConflict: 'discovery_key', ignoreDuplicates: true }).select('id');
  if (error) throw error;
  return reply({ added: data.length, unavailable });
}

const message = 'Hi, this is Justen with EcoHaven Solutions. Are you looking for sprinkler installation or drought-tolerant landscaping for your project? EcoHavenPro.com';

async function outreach(body: Record<string, unknown>, config: Record<string, string>) {
  const id = Number(body.id);
  if (!Number.isSafeInteger(id) || id < 1) return reply({ error: 'Invalid lead.' }, 400);
  const { data: lead, error } = await db.from('leads')
    .select('id,phone,email,status,discovery_key').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!lead?.discovery_key || ['converted', 'lost'].includes(lead.status)) return reply({ error: 'Lead is unavailable.' }, 404);
  if (body.channel === 'sms') {
    if (env('LEAD_WORK_SMS_READY') !== 'true') return reply({ error: 'Work SMS is waiting for the CRM text bridge setup.' }, 503);
    const consent = text(body.consent, 2000);
    const phone = text(lead.phone, 50).replace(/[^0-9]/g, '').replace(/^1(?=\d{10}$)/, '');
    if (!consent || !/^\d{10}$/.test(phone)) return reply({ error: 'Save an opted-in US phone and record advance consent.' }, 400);
    const { error } = await db.rpc('queue_discovered_lead_sms', {
      p_lead: id, p_phone: `+1${phone}`, p_consent: consent, p_body: 'Hi, this is Justen at EcoHaven Solutions. Need sprinklers or landscaping for your project? EcoHavenPro.com. Reply STOP to opt out.',
    });
    if (error?.code === '23505') return reply({ error: 'Outreach already exists for this lead or recipient.' }, 409);
    if (error) throw error;
    return reply({ status: 'Queued for the Work SIM' });
  }
  if (body.channel !== 'email') return reply({ error: 'Unknown outreach channel.' }, 400);
  const email = text(lead.email).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return reply({ error: 'Save a valid business email first.' }, 400);
  const gateway = config.ecohaven_lead_email_gateway || env('LEAD_EMAIL_GATEWAY');
  const gatewayKey = config.ecohaven_lead_email_gateway_key || env('LEAD_EMAIL_GATEWAY_KEY');
  const address = config.ecohaven_lead_mailing_address || env('LEAD_MAILING_ADDRESS');
  if (!gateway || !gatewayKey || !address) return reply({ error: 'Configure the email gateway and business mailing address first.' }, 503);
  const { error: claimError } = await db.from('lead_outreach').insert({
    lead_id: id, channel: 'email', recipient: email, status: 'attempted',
  });
  if (claimError?.code === '23505') return reply({ error: 'Outreach already exists for this lead or recipient.' }, 409);
  if (claimError) throw claimError;
  let status = 'check delivery';
  try {
    const response = await fetch(https(gateway), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gatewayKey}` },
      body: JSON.stringify({ idempotency_key: `ecohaven-lead-${id}`, to: email,
        subject: 'Landscaping help for your construction project',
        body: `Hello,\n\nI came across a recent construction permit in the Spokane area and wanted to introduce EcoHaven Solutions. If you need landscaping or irrigation services for the project, we would be glad to help with planning, installation, or an estimate.\n\nPlease feel free to reach out.\n\nJusten Sather\nEcoHaven Solutions LLC\nEcoHavenPro.com\n\nAdvertisement from EcoHaven Solutions\n${address}\nReply UNSUBSCRIBE to opt out of future marketing emails.` }),
    });
    if (response.ok) status = 'accepted by email gateway';
  } catch { /* A retry could send a duplicate. */ }
  const { error: updateError } = await db.from('lead_outreach').update({ status }).eq('lead_id', id);
  if (updateError) throw updateError;
  return reply({ status });
}

async function dailyOutreach(config: Record<string, string>) {
  const gateway = config.ecohaven_lead_email_gateway || env('LEAD_EMAIL_GATEWAY');
  const gatewayKey = config.ecohaven_lead_email_gateway_key || env('LEAD_EMAIL_GATEWAY_KEY');
  const address = config.ecohaven_lead_mailing_address || env('LEAD_MAILING_ADDRESS');
  if (!gateway || !gatewayKey || !address) return reply({ error: 'Configure the email gateway and business mailing address first.' }, 503);

  const scanResponse = await scan(config);
  if (!scanResponse.ok) return scanResponse;
  const scanSummary = await scanResponse.json();

  const { data: leads, error } = await db.from('leads')
    .select('id,email,status,source,discovery_key')
    .not('discovery_key', 'is', null);
  if (error) throw error;
  const { data: outreachRows, error: outreachError } = await db.from('lead_outreach').select('lead_id');
  if (outreachError) throw outreachError;
  const alreadyContacted = new Set((outreachRows || []).map((row: { lead_id: number }) => row.lead_id));
  const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const eligible = (leads || []).filter((lead: { id: number; email?: string; status?: string; source?: string; discovery_key?: string }) => {
    const source = String(lead.source || '');
    const key = String(lead.discovery_key || '');
    const isPermitLead = /permit/i.test(source) || /^(?:spokanegis|permitstack):/i.test(key);
    return isPermitLead && !source.startsWith('Qualified from ') &&
      !!lead.email && validEmail.test(lead.email.trim()) &&
      !['converted', 'lost'].includes(String(lead.status || '').toLowerCase());
  });
  const pending = eligible.filter((lead: { id: number }) => !alreadyContacted.has(lead.id));
  let accepted = 0;
  let uncertain = 0;
  let failed = 0;
  for (let offset = 0; offset < pending.length; offset += 5) {
    const batch = pending.slice(offset, offset + 5);
    const results = await Promise.all(batch.map(async (lead: { id: number }) => {
      const response = await outreach({ id: lead.id, channel: 'email' }, config);
      const result = await response.json();
      return { ok: response.ok, status: String(result.status || result.error || '') };
    }));
    for (const result of results) {
      if (result.ok && result.status === 'accepted by email gateway') accepted += 1;
      else if (result.ok) uncertain += 1;
      else if (result.status.includes('already exists')) uncertain += 1;
      else failed += 1;
    }
  }
  return reply({
    scan_added: Number(scanSummary.added || 0),
    eligible_with_email: eligible.length,
    already_contacted: eligible.length - pending.length,
    accepted_by_gateway: accepted,
    delivery_uncertain: uncertain,
    failed,
  });
}

async function outreachStatus(id: number) {
  if (!Number.isSafeInteger(id) || id < 1) return reply({ error: 'Invalid lead.' }, 400);
  const { data, error } = await db.from('lead_outreach').select('status, queue_id').eq('lead_id', id).maybeSingle();
  if (error) throw error;
  if (!data) return reply({ status: '' });
  if (data.queue_id) {
    const { data: queue, error: queueError } = await db.from('sms_queue')
      .select('status, error, claimed_at').eq('id', data.queue_id).maybeSingle();
    if (queueError) throw queueError;
    if (queue?.status === 'sending') {
      const recent = Date.now() - Date.parse(queue.claimed_at) <= 10 * 60_000;
      return reply({ status: recent ? 'Sending from Work SIM' : 'Check delivery on the phone' });
    }
    if (queue?.status === 'failed') return reply({ status: queue.error || 'SMS failed' });
    if (queue?.status === 'sent') return reply({ status: 'Sent by Work SIM' });
  }
  return reply({ status: data.status });
}


async function weatherOpportunities() {
  const requestHeaders = {
    'User-Agent': 'EcoHaven Solutions CRM (https://ecohavenpro.com)',
    'Accept': 'application/geo+json',
  };
  const pointData = await getJson('https://api.weather.gov/points/47.6588,-117.426', { headers: requestHeaders });
  const forecastUrl = text(pointData?.properties?.forecast, 500);
  const parsedForecastUrl = https(forecastUrl);
  const forecastPath = parsedForecastUrl.pathname.split('/');
  if (parsedForecastUrl.hostname !== 'api.weather.gov' || forecastPath.length !== 5 ||
      forecastPath[1] !== 'gridpoints' || forecastPath[4] !== 'forecast') {
    throw new Error('Unexpected weather forecast endpoint.');
  }
  const forecast = await getJson(parsedForecastUrl.href, { headers: requestHeaders });
  if (!Array.isArray(forecast?.properties?.periods)) throw new Error('Unexpected weather forecast response.');
  const drafts = [];
  for (const period of forecast.properties.periods.slice(0, 14)) {
    const temperature = Number(period.temperature);
    const precipValue = period.probabilityOfPrecipitation?.value;
    const precip = typeof precipValue === 'number' ? precipValue : Number.NaN;
    const date = text(period.name, 60);
    let trigger = '';
    let title = '';
    let messageText = '';
    if (period.isDaytime && temperature >= 85 && Number.isFinite(precip) && precip <= 20) {
      trigger = 'hot-dry';
      title = 'Hot and dry outlook';
      messageText = 'Warm, dry weather is ahead. Consider a voluntary customer reminder about irrigation checks and water-wise landscaping.';
    } else if (!period.isDaytime && temperature <= 32) {
      trigger = 'freeze';
      title = 'Freezing overnight outlook';
      messageText = 'Freezing temperatures are forecast overnight. Consider a seasonal reminder about protecting exposed irrigation equipment.';
    } else if (period.isDaytime && Number.isFinite(precip) && precip >= 70) {
      trigger = 'heavy-rain';
      title = 'Rain likely';
      messageText = 'Rain is likely. Consider checking drainage concerns or rescheduling outdoor estimates if needed.';
    }
    if (trigger) drafts.push({ trigger, date, title, forecast: text(period.shortForecast, 120), message: messageText });
  }
  return reply({ checked_at: new Date().toISOString(), drafts });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers });
  if (req.method !== 'POST') return reply({ error: 'POST only.' }, 405);
  try {
    const body = await req.json();
    const token = (req.headers.get('Authorization') || '').replace(/^Bearer /i, '');
    const { data: config, error: configError } = await db.rpc('ecohaven_lead_configuration');
    if (configError || !config) throw new Error('Configuration unavailable');
    const cron = config.ecohaven_lead_cron || env('LEAD_CRON_SECRET');
    if (cron && token === cron && (body.action === 'scan' || body.action === 'daily-outreach')) {
      const automationKey = body.action === 'scan' ? 'daily-permit-scan' : 'daily-lead-email';
      if (await automationPaused()) {
        await recordAutomationRun(automationKey, 'paused', {}, 'Scheduled automations are paused.');
        return reply({ paused: true, message: 'Scheduled automations are paused.' });
      }
      const operation = body.action === 'scan' ? () => scan(config) : () => dailyOutreach(config);
      return await loggedAutomation(automationKey, operation);
    }
    if (!token) return reply({ error: 'Sign in to EcoHaven first.' }, 401);
    const { data, error } = await db.auth.getUser(token);
    const operators = env('LEAD_OPERATOR_EMAILS').split(',').map((email) => email.trim().toLowerCase());
    const isConfirmedOwner = !error && data.user?.email_confirmed_at && data.user.email?.trim().toLowerCase() === 'ecohaven.llc@gmail.com';
    const isConfiguredOperator = !error && data.user?.email_confirmed_at && !!data.user.email && operators.includes(data.user.email.trim().toLowerCase());
    if (!isConfirmedOwner && !isConfiguredOperator) {
      return reply({ error: 'This account cannot run lead outreach.' }, 403);
    }
    if (body.action === 'weather') return await weatherOpportunities();
    if (body.action === 'configure') return await configure(body, config);
    if (body.action === 'scan') return await scan(config);
    if (body.action === 'outreach') return await outreach(body, config);
    if (body.action === 'status') return await outreachStatus(Number(body.id));
    return reply({ error: 'Unknown action.' }, 400);
  } catch (error) {
    console.error(error instanceof Error ? error.name : 'Lead operation error');
    return reply({ error: 'Lead operation failed. Check function configuration and deployment.' }, 500);
  }
});
