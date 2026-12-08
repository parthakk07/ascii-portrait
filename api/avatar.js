// Vercel Node function: GET /api/avatar?handle=<x handle>
// Fallback for browsers that cannot reach unavatar.io / pbs.twimg.com directly (CORS, blockers).
// Returns the 400x400 profile picture bytes, or JSON { error } with a matching status.
const HANDLE = /^[A-Za-z0-9_]{1,15}$/;

module.exports = async (req, res) => {
  const json = (code, obj) => {
    res.statusCode = code;
    res.setHeader('content-type', 'application/json');
    res.setHeader('cache-control', 'no-store');
    res.end(JSON.stringify(obj));
  };
  const headers = process.env.UNAVATAR_API_KEY ? { 'x-api-key': process.env.UNAVATAR_API_KEY } : {};
  const handle = (new URL(req.url, 'http://x').searchParams.get('handle') || '').replace(/^@/, '');
  if (!HANDLE.test(handle)) return json(400, { error: 'bad_handle' });
  try {
    const meta = await fetch(`https://unavatar.io/x/${handle}?json&fallback=false`, { headers });
    if (meta.status === 404) return json(404, { error: 'not_found' });
    if (meta.status === 429) return json(429, { error: 'rate_limited' });
    if (!meta.ok) return json(502, { error: 'unreachable' });
    const { url } = await meta.json();
    if (!url) return json(404, { error: 'not_found' });
    if (/default_profile/.test(url)) return json(422, { error: 'default_avatar' });
    const big = url.replace(/_(normal|bigger|mini|200x200|reasonably_small)(\.\w+)$/, '_400x400$2');
    let img = await fetch(big);
    if (!img.ok) img = await fetch(`https://unavatar.io/x/${handle}?fallback=false`, { headers });
    if (!img.ok) return json(502, { error: 'unreachable' });
    res.statusCode = 200;
    res.setHeader('content-type', img.headers.get('content-type') || 'image/jpeg');
    res.setHeader('cache-control', 'public, s-maxage=3600, stale-while-revalidate=86400');
    res.end(Buffer.from(await img.arrayBuffer()));
  } catch (e) {
    json(502, { error: 'unreachable' });
  }
};
