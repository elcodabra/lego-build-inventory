// /api/render auth, CORS and input checks, plus the mcp client errors: node test/render-auth.mjs
// No network, no ffmpeg, no blob storage: renderer and upload are stubbed.
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const guard = require('../lib/render-guard.cjs');
const { default: handler } = await import('../api/render.mjs');
const ok = (m) => console.log('  ok  ' + m);

const MODEL = { title: 'Cat', steps: [[{ id: '3001', color: 'red', at: [0, 0, 0] }]] };
function call({ method = 'POST', headers = {}, body = { model: MODEL } } = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const req = Readable.from([Buffer.from(raw)]);
  req.method = method; req.headers = headers;
  const out = { status: 0, headers: {}, json: null };
  const res = {
    setHeader: (k, v) => { out.headers[k.toLowerCase()] = v; },
    status(c) { out.status = c; return this; },
    json(j) { out.json = j; return this; },
    end() { return this; },
  };
  const calls = [];
  const deps = {
    nodefilm: { render: async (m, file, o) => { calls.push({ m, o }); require('node:fs').writeFileSync(file, 'x'); return { file, frames: 1 }; } },
    upload: async () => 'https://blob.example/v.mp4',
  };
  return handler(req, res, deps).then(() => ({ ...out, calls }));
}
const env = (s, m) => { if (s == null) delete process.env.RENDER_SECRET; else process.env.RENDER_SECRET = s; if (m == null) delete process.env.MEDIA_BLOB_TOKEN; else process.env.MEDIA_BLOB_TOKEN = m; };

env(null, 'tok');
let r = await call({ headers: { 'x-render-secret': 'anything' } });
assert.equal(r.status, 503); assert.equal(r.calls.length, 0);
ok('fails closed with 503 when RENDER_SECRET is unset');

env('s3cret', 'tok');
assert.equal((await call()).status, 401);
assert.equal((await call({ headers: { 'x-render-secret': 'wrong' } })).status, 401);
assert.equal((await call({ headers: { 'x-render-secret': 's3cre' } })).status, 401);
assert.equal((await call({ headers: { authorization: 'Bearer nope' } })).status, 401);
ok('401 on missing or wrong secret (header and Bearer)');

r = await call({ headers: { 'x-render-secret': 's3cret' } });
assert.equal(r.status, 200); assert.equal(r.json.url, 'https://blob.example/v.mp4');
r = await call({ headers: { authorization: 'Bearer s3cret' } });
assert.equal(r.status, 200);
ok('correct secret renders (x-render-secret or Bearer)');
assert.equal(r.headers['access-control-allow-origin'], undefined);
r = await call({ method: 'OPTIONS', headers: { origin: 'https://evil.example' } });
assert.equal(r.status, 405); assert.equal(r.headers['access-control-allow-origin'], undefined);
ok('no CORS headers, preflight refused');

env('s3cret', null);
r = await call({ headers: { 'x-render-secret': 's3cret' } });
assert.equal(r.status, 503); assert.match(r.json.error, /MEDIA_BLOB_TOKEN/); assert.equal(r.calls.length, 0);
ok('503 before rendering when MEDIA_BLOB_TOKEN is missing');

env('s3cret', 'tok');
const H = { 'x-render-secret': 's3cret' };
for (const [body, re] of [
  [{}, /model/], [{ model: { steps: [] } }, /steps/],
  [{ model: { steps: Array.from({ length: 201 }, () => [{}]) } }, /too many steps/],
  [{ model: { steps: [Array.from({ length: 3001 }, () => ({}))] } }, /too many parts/],
  [{ model: MODEL, format: 'giant' }, /format/],
  [{ model: MODEL, opts: { scale: 50 } }, /scale/], [{ model: MODEL, opts: { fps: 240 } }, /fps/],
  [{ model: MODEL, opts: { preset: 'placebo' } }, /unknown option/],
  [{ model: MODEL, opts: { onProgress: 1 } }, /unknown option/],
  [{ model: MODEL, reverse: 'yes' }, /reverse/], [{ model: MODEL, outName: 'x'.repeat(81) }, /outName/],
]) {
  r = await call({ headers: H, body });
  assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80)); assert.match(r.json.error, re); assert.equal(r.calls.length, 0);
}
assert.equal((await call({ headers: H, body: 'not json' })).status, 400);
r = await call({ headers: H, body: { model: { ...MODEL, evil: 1 }, opts: { scale: 2 / 3, fps: 24 }, outName: '../../etc/x' } });
assert.equal(r.status, 200); assert.deepEqual(r.calls[0].o, { scale: 2 / 3, fps: 24, format: 'vertical' }); assert.equal(r.calls[0].m.evil, undefined);
ok('input validated: limits on steps/parts, whitelisted options, unknown fields dropped');

// mcp client
await assert.rejects(guard.callRender('https://x/api/render', '', {}, async () => { throw new Error('no call'); }), /RENDER_SECRET is not set/);
let sent;
const fake = (status, body) => async (u, init) => { sent = init; return { ok: status < 300, status, text: async () => body, json: async () => JSON.parse(body) }; };
assert.equal((await guard.callRender('u', 'k', { a: 1 }, fake(200, '{"url":"https://v"}'))).url, 'https://v');
assert.equal(sent.headers['x-render-secret'], 'k');
await assert.rejects(guard.callRender('u', 'k', {}, fake(503, '{"error":"video storage not configured: MEDIA_BLOB_TOKEN is not set"}')), /\(503\).*MEDIA_BLOB_TOKEN/);
await assert.rejects(guard.callRender('u', 'k', {}, fake(401, '<html>Vercel Authentication</html>')), /deployment protection/);
await assert.rejects(guard.callRender('u', 'k', {}, fake(200, '{}')), /no video URL/);
await assert.rejects(guard.callRender('u', 'k', {}, async () => { throw new Error('ECONNREFUSED'); }), /cannot reach/);
ok('mcp client sends the secret and throws clear errors (no secret, 5xx, protection, no URL, network)');
console.log('render-auth: all ok');
