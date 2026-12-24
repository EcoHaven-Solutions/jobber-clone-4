// Supabase Edge Function: calendar-feed
// Paste into Supabase Dashboard -> Edge Functions -> Deploy a new function -> Via Editor.
// IMPORTANT: after deploying, turn OFF "Enforce JWT verification" for this
// one function specifically -- calendar apps (Apple/Google Calendar) can't
// send a login token when they check for updates, so this URL is the
// "shareable link" itself, same as any calendar subscription link works.
// No other secrets needed beyond the pre-set SUPABASE_URL/SERVICE_ROLE_KEY.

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

function escapeIcsText(str: string) {
  return String(str || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

function toIcsDateTime(dateStr: string, timeStr: string | null) {
  const time = (timeStr || '00:00').replace(':', '');
  return `${dateStr.replace(/-/g, '')}T${time}00`;
}

Deno.serve(async (req) => {
  if (!(await isSignedIn(req))) {
    return new Response('Please sign in to the app first.', { status: 401 });
  }
  try {
    const { data: jobs } = await supabase
      .from('jobs')
      .select('*, customers(name, phone, address, city, state)')
      .not('scheduled_date', 'is', null)
      .neq('status', 'cancelled');

    const events = (jobs || []).map((job: any) => {
      const customer = job.customers;
      const start = toIcsDateTime(job.scheduled_date, job.scheduled_time);
      const end = job.scheduled_time_end ? toIcsDateTime(job.scheduled_date, job.scheduled_time_end) : null;
      const description = [
        job.description,
        customer ? `Customer: ${customer.name} (${customer.phone || 'no phone on file'})` : '',
      ]
        .filter(Boolean)
        .join('\\n\\n');
      const location = customer && customer.address ? `${customer.address}, ${customer.city || ''} ${customer.state || ''}`.trim() : '';

      return [
        'BEGIN:VEVENT',
        `UID:job-${job.id}@ecohavenpro.local`,
        `DTSTAMP:${start}Z`,
        `DTSTART:${start}`,
        end ? `DTEND:${end}` : '',
        `SUMMARY:${escapeIcsText(job.title)} — ${escapeIcsText(customer ? customer.name : '')}`,
        description ? `DESCRIPTION:${escapeIcsText(description)}` : '',
        location ? `LOCATION:${escapeIcsText(location)}` : '',
        `STATUS:${job.status === 'completed' ? 'CONFIRMED' : 'TENTATIVE'}`,
        'END:VEVENT',
      ]
        .filter(Boolean)
        .join('\r\n');
    });

    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//EcoHaven Solutions LLC//FieldBase//EN',
      'CALSCALE:GREGORIAN',
      'X-WR-CALNAME:EcoHaven Jobs',
      ...events,
      'END:VCALENDAR',
    ].join('\r\n');

    return new Response(ics, {
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': 'inline; filename="ecohaven-jobs.ics"',
      },
    });
  } catch (err) {
    return new Response(`Error building calendar: ${err.message}`, { status: 500 });
  }
});
