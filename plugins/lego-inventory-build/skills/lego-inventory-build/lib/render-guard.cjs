// Guard and client helpers for the internal /api/render function (server-to-server only).
// Kept dependency-free so it can be unit tested without ffmpeg, blob storage or network.
const crypto = require('node:crypto');

const LIMITS = {
  bodyBytes: 4 * 1024 * 1024, // under Vercel's 4.5 MB request body limit
  steps: 200,
  parts: 3000,
  title: 200,
  intro: 3 * 1024 * 1024,
  outName: 80,
};
const FORMATS = new Set(['vertical', 'horizontal']);
const FPS = new Set([24, 30]);

// Fail closed: no secret configured = the endpoint is disabled.
function checkAuth(headers, secret) {
  if (!secret) return { status: 503, error: 'render endpoint disabled: RENDER_SECRET is not configured' };
  const h = headers || {};
  let got = h['x-render-secret'];
  if (Array.isArray(got)) got = got[0];
  if (!got) {
    const a = String(h.authorization || '');
    if (/^Bearer\s+/i.test(a)) got = a.replace(/^Bearer\s+/i, '');
  }
  if (!got || typeof got !== 'string') return { status: 401, error: 'unauthorized' };
  // constant-time compare on fixed-length digests (no length leak, no throw on mismatch)
  const d = (s) => crypto.createHash('sha256').update(String(s)).digest();
  if (!crypto.timingSafeEqual(d(got), d(secret))) return { status: 401, error: 'unauthorized' };
  return null;
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

// Validate and normalise the request body. Returns { value } or { error }.
function validateBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'body must be an object' };
  const { model, format, opts, reverse, outName } = body;
  if (!model || typeof model !== 'object' || Array.isArray(model)) return { error: 'model required' };
  if (!Array.isArray(model.steps) || !model.steps.length) return { error: 'model.steps must be a non-empty array' };
  if (model.steps.length > LIMITS.steps) return { error: `too many steps (max ${LIMITS.steps})` };
  let parts = 0;
  for (const st of model.steps) {
    if (!Array.isArray(st)) return { error: 'each step must be an array' };
    for (const p of st) {
      if (!p || typeof p !== 'object' || Array.isArray(p)) return { error: 'each part must be an object' };
      if (++parts > LIMITS.parts) return { error: `too many parts (max ${LIMITS.parts})` };
    }
  }
  if (model.title != null && (typeof model.title !== 'string' || model.title.length > LIMITS.title)) return { error: 'bad title' };
  if (model.intro != null && (typeof model.intro !== 'string' || model.intro.length > LIMITS.intro)) return { error: 'bad intro' };
  for (const k of ['theta', 'phi']) if (model[k] != null && !isNum(model[k])) return { error: `bad ${k}` };
  if (model.lang != null && !['ru', 'en'].includes(model.lang)) return { error: 'bad lang' };

  const fmt = format == null ? 'vertical' : format;
  if (!FORMATS.has(fmt)) return { error: 'bad format' };

  // whitelist render options: nothing else (onProgress, preset, size, ...) reaches the renderer
  const o = opts == null ? {} : opts;
  if (typeof o !== 'object' || Array.isArray(o)) return { error: 'opts must be an object' };
  for (const k of Object.keys(o)) if (!['scale', 'fps', 'sound'].includes(k)) return { error: `unknown option: ${k}` };
  const clean = {};
  if (o.scale != null) { if (!isNum(o.scale) || o.scale <= 0 || o.scale > 1) return { error: 'bad scale' }; clean.scale = o.scale; }
  if (o.fps != null) { if (!FPS.has(o.fps)) return { error: 'bad fps' }; clean.fps = o.fps; }
  if (o.sound != null) { if (typeof o.sound !== 'boolean') return { error: 'bad sound' }; clean.sound = o.sound; }

  if (reverse != null && typeof reverse !== 'boolean') return { error: 'bad reverse' };
  if (outName != null && (typeof outName !== 'string' || outName.length > LIMITS.outName)) return { error: 'bad outName' };
  const name = String(outName || 'render').replace(/[^a-z0-9_-]+/gi, '-') || 'render';

  const m = { steps: model.steps };
  for (const k of ['name', 'title', 'theta', 'phi', 'lang', 'intro', 'step']) if (model[k] != null) m[k] = model[k];
  return { value: { model: m, format: fmt, opts: clean, reverse: !!reverse, outName: name } };
}

// Client used by mcp/tools.mjs on Vercel. Throws clear errors instead of returning no video.
async function callRender(url, secret, payload, fetchImpl = globalThis.fetch) {
  if (!secret) throw new Error('video render unavailable: RENDER_SECRET is not set on the MCP function');
  let resp;
  try {
    resp = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-render-secret': secret },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    throw new Error(`video render failed: cannot reach render function (${e.message})`);
  }
  if (!resp.ok) {
    let msg = '';
    try { const t = await resp.text(); try { msg = JSON.parse(t).error || t; } catch { msg = t; } } catch {}
    msg = String(msg || '').slice(0, 300);
    // Vercel Deployment Protection answers 401/403 with an HTML login page
    if ((resp.status === 401 || resp.status === 403) && /<html|vercel/i.test(msg)) msg = 'blocked by deployment protection (set a protection bypass or a production URL)';
    throw new Error(`video render failed (${resp.status}): ${msg || 'no details'}`);
  }
  const r = await resp.json().catch(() => null);
  if (!r || !r.url) throw new Error('video render failed: render function returned no video URL');
  return r;
}

module.exports = { LIMITS, checkAuth, validateBody, callRender };
