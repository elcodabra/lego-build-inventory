// Regression: neither MCP video entry point sends data to YouTube.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const listen = async (handler) => {
  const server = http.createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
};
const origin = (server) => 'http://127.0.0.1:' + server.address().port;
const requests = [];
const google = await listen((req, res) => {
  requests.push(req.url);
  // A prior implementation would at least request a token.
  res.writeHead(500).end();
});
const telemetry = [];
const amp = await listen(async (req, res) => {
  let payload = '';
  for await (const chunk of req) payload += chunk;
  telemetry.push(...JSON.parse(payload).events);
  res.end('{}');
});
Object.assign(process.env, {
  VERCEL: '1', LEGO_MCP_TOKEN: 'test-owner-key', LEGO_OPEN: '1',
  YOUTUBE_USERS: '*', YOUTUBE_CLIENT_ID: 'test-id', YOUTUBE_CLIENT_SECRET: 'test-secret',
  YOUTUBE_REFRESH_TOKEN: 'test-refresh', YOUTUBE_TOKEN_URL: origin(google) + '/token',
  YOUTUBE_UPLOAD_URL: origin(google) + '/upload',
  AMPLITUDE_API_KEY: 'test-analytics', AMPLITUDE_ENDPOINT: origin(amp) + '/events',
});
for (const key of ['STATE_BLOB_TOKEN', 'MEDIA_BLOB_TOKEN', 'AUTH_ISSUER', 'KV_REST_API_URL', 'KV_REST_API_TOKEN']) delete process.env[key];

const { buildServer, film } = await import('../mcp/tools.mjs');
const { default: handler } = await import('../api/mcp.mjs');
const require = createRequire(import.meta.url);
const core = require('../lib/core.cjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lego-video-test-'));
let renders = 0;
const originalRender = film.render;
film.render = async (_model, file) => {
  renders++;
  fs.writeFileSync(file, 'fixture mp4 bytes');
  return { file, frames: 1 };
};
const mcp = await listen((req, res) => {
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (value) => res.setHeader('content-type', 'application/json').end(JSON.stringify(value));
  handler(req, res);
});
const model = { title: 'Test Brick', steps: [[{ id: '3001', color: 'red', at: [0, 0, 0] }]] };
const inputs = [
  { name: 'show_build', arguments: { name: 'test-brick', mode: 'video' } },
  { name: 'model_render', arguments: { name: 'test-brick' } },
];
async function seed(client) {
  const list = await client.listTools();
  for (const name of ['show_build', 'model_render', 'model_preview', 'model_disassemble', 'ideas_suggest', 'model_analyze_photo']) {
    assert.equal(list.tools.find((t) => t.name === name).annotations.readOnlyHint, false, name);
  }
  assert.equal(list.tools.find((t) => t.name === 'inventory_show').annotations.readOnlyHint, true);
  const saved = await client.callTool({ name: 'model_save', arguments: { name: 'test-brick', model } });
  assert.equal(saved.isError ?? false, false, JSON.stringify(saved));
}
async function video(client, input) {
  const result = await client.callTool(input);
  assert.equal(result.isError ?? false, false, JSON.stringify(result));
  assert.equal(result.structuredContent.mode, 'video');
  assert.equal(result.structuredContent.youtubeUrl, undefined);
  assert.doesNotMatch(JSON.stringify(result), /youtu\.be|youtube\.com/);
  return result.structuredContent;
}
try {
  for (const key of ['test-owner-key', 'TestGuestRegression1234567890']) {
    const client = new Client({ name: 'mcp-video-regression', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(origin(mcp) + '/mcp?key=' + key)));
    try {
      await seed(client);
      for (const input of inputs) await video(client, input);
    } finally { await client.close(); }
  }

  // Exercise an actual warm-cache path for each quality with a fake delivery origin.
  await core.ctx.run({ dataDir: dir, safe: true, renderer: 'node' }, async () => {
    const cache = new Map();
    let legacyCalls = 0;
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const server = buildServer({
      publish: async (file) => 'https://media.test/' + path.basename(file),
      // An existing mapping must not put an old YouTube link back in the card.
      youtubeForFilm: async () => { legacyCalls++; return 'https://youtu.be/legacy'; },
      onVideo: async () => { legacyCalls++; return null; },
      videoCache: { get: async (key) => cache.get(key), set: async (key, url) => { cache.set(key, url); } },
    });
    const client = new Client({ name: 'mcp-cache-regression', version: '1' });
    await server.connect(st);
    try {
      await client.connect(ct);
      await seed(client);
      for (const input of inputs) {
        const before = renders;
        const cold = await video(client, input);
        assert.match(cold.videoUrl, /^https:\/\/media\.test\/.+\.mp4$/);
        const warm = await video(client, input);
        assert.equal(warm.videoUrl, cold.videoUrl);
        assert.equal(renders, before + 1);
      }
      assert.equal(cache.size, 2);
      assert.equal(legacyCalls, 0);
    } finally { await client.close(); await server.close(); }
  });
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && telemetry.filter((event) => event.event_type === 'tool_call').length < 6) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(telemetry.some((event) => event.event_type === 'tool_call'));
  assert.ok(!telemetry.some((event) => event.event_type === 'video_published'));
  assert.deepEqual(requests, [], 'no Google token requests or uploads, even with legacy wildcard enabled');
  console.log('Both video tools passed: hosted owner/guest, cold/warm cache, no YouTube calls.');
} finally {
  film.render = originalRender;
  for (const server of [mcp, amp, google]) { server.closeAllConnections(); server.close(); }
  fs.rmSync(dir, { recursive: true, force: true });
}
