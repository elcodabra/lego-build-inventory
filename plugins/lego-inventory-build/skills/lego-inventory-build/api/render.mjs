// Separate Vercel serverless function for video rendering.
// This function carries ffmpeg-static (~40 MB) in its bundle so that the main api/mcp function
// does not have to, dropping api/mcp from ~50 MB to ~10 MB.
//
// Called internally by api/mcp via fetch when a build video is needed.
// POST /api/render  { model, format, opts, reverse }
// Returns { url, frames, seconds, width, height, drawMs, skipped, audio }
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const guard = require('../lib/render-guard.cjs');
let blob = null;
const B = async () => (blob ||= await import('@vercel/blob'));

async function upload(file, MEDIA) {
  const buf = fs.readFileSync(file);
  const { put } = await B();
  const ext = path.extname(file);
  const name = `media/${crypto.randomBytes(12).toString('hex')}-${path.basename(file, ext)}${ext}`;
  const r = await put(name, buf, {
    access: 'public', addRandomSuffix: false,
    contentType: ext === '.mp4' ? 'video/mp4' : 'image/png',
    token: MEDIA,
  });
  return r.url;
}

function ffmpegPath() {
  if (process.env.FFMPEG) return process.env.FFMPEG;
  try { return require('ffmpeg-static'); } catch { return 'ffmpeg'; }
}

// Server-to-server only: no CORS headers, so browsers on other origins cannot call it.
// Auth: RENDER_SECRET is required (503 if unset), sent as x-render-secret or Authorization: Bearer.
export default async function handler(req, res, deps = {}) {
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'method not allowed' }); }

  const denied = guard.checkAuth(req.headers, process.env.RENDER_SECRET);
  if (denied) return res.status(denied.status).json({ error: denied.error });

  // check before rendering: without blob storage the video would be rendered and then lost
  const MEDIA = process.env.MEDIA_BLOB_TOKEN;
  if (!MEDIA) return res.status(503).json({ error: 'video storage not configured: MEDIA_BLOB_TOKEN is not set' });

  let body;
  try {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > guard.LIMITS.bodyBytes) return res.status(413).json({ error: 'body too large' });
      chunks.push(c);
    }
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (e) {
    return res.status(400).json({ error: 'bad json' });
  }

  const v = guard.validateBody(body);
  if (v.error) return res.status(400).json({ error: v.error });
  const { model, format, opts, reverse, outName } = v.value;

  const dir = `/tmp/render-${crypto.randomBytes(6).toString('hex')}`;
  fs.mkdirSync(dir, { recursive: true });

  try {
    const nf = deps.nodefilm || require('../lib/nodefilm.cjs');
    const outFile = path.join(dir, outName + '.mp4');

    const t0 = Date.now();
    const r = await nf.render(model, outFile, { ...opts, format });
    const renderMs = Date.now() - t0;

    let finalFile = r.file;

    // Reverse the video if requested (for disassembly videos)
    if (reverse) {
      const revFile = outFile.replace('.mp4', '-rev.mp4');
      const { execFileSync } = require('node:child_process');
      const ff = ffmpegPath();
      execFileSync(ff, [
        '-y', '-i', r.file,
        '-vf', 'reverse',
        ...(r.audio ? ['-af', 'areverse'] : ['-an']),
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '23',
        '-movflags', '+faststart', revFile,
      ], { stdio: 'ignore' });
      finalFile = revFile;
    }

    const url = await (deps.upload || upload)(finalFile, MEDIA);
    if (!url) throw new Error('upload returned no URL');
    const stat = fs.statSync(finalFile);

    return res.status(200).json({
      url,
      frames: r.frames,
      seconds: r.seconds,
      width: r.width,
      height: r.height,
      drawMs: r.drawMs,
      skipped: r.skipped,
      audio: r.audio,
      renderMs,
      bytes: stat.size,
      reversed: !!reverse,
    });
  } catch (e) {
    console.error('render error:', e);
    return res.status(500).json({ error: 'render failed' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
