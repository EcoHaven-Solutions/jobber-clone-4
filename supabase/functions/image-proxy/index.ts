// Supabase Edge Function: image-proxy
//
// Why this exists: the Design page's "Download PDF" / "Download PNG" buttons
// rasterize the print sheet with html2canvas, which needs to read each
// image's actual pixels into a <canvas>. Your own uploaded photos (Supabase
// Storage) already send permissive CORS headers, so those work fine. Plant
// catalog photos are hotlinked from a few outside sites (iNaturalist,
// Wikimedia Commons, gardenology.org), none of which send CORS headers for
// anonymous canvas reads -- the browser blocks the read as a security
// precaution ("tainted canvas"), so those photos quietly come out blank in
// the download even though they display fine everywhere else in the app
// (plain <img> display was never subject to this rule -- only canvas
// readback is).
//
// This function fetches the image server-side (Deno has no browser-style
// CORS restriction) and re-serves the bytes with Access-Control-Allow-Origin
// set, so the browser will happily read it into a canvas. It only proxies a
// small allowlist of known plant-photo hosts -- it is a public, unauthenticated
// endpoint (JWT verification off, like calendar-feed/public-lead-intake), so
// without an allowlist it would be an open relay anyone could abuse.

const ALLOWED_HOSTS = [
  'inaturalist-open-data.s3.amazonaws.com',
  'static.inaturalist.org',
  'upload.wikimedia.org',
  'gardenology.org',
];

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: CORS_HEADERS });
  }

  const jsonError = (message, status) =>
    new Response(JSON.stringify({ error: message }), {
      status,
      headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
    });

  let target;
  try {
    const requestUrl = new URL(req.url);
    const rawUrl = requestUrl.searchParams.get('url');
    if (!rawUrl) return jsonError('Missing "url" query parameter.', 400);
    target = new URL(rawUrl);
  } catch (err) {
    return jsonError('Invalid "url" parameter.', 400);
  }

  if (target.protocol !== 'https:') {
    return jsonError('Only https:// image URLs are allowed.', 400);
  }
  if (!ALLOWED_HOSTS.includes(target.hostname)) {
    return jsonError(`Host not allowed: ${target.hostname}`, 403);
  }

  try {
    const upstream = await fetch(target.toString());
    if (!upstream.ok) {
      return jsonError(`Upstream image fetch failed (${upstream.status}).`, 502);
    }
    const contentType = upstream.headers.get('content-type') || 'image/jpeg';
    const body = await upstream.arrayBuffer();
    return new Response(body, {
      headers: {
        ...CORS_HEADERS,
        'Content-Type': contentType,
        // Plant reference photos never change once picked -- cache hard.
        'Cache-Control': 'public, max-age=604800, immutable',
      },
    });
  } catch (err) {
    return jsonError(`Proxy error: ${err.message}`, 500);
  }
});
