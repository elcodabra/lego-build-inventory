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
const core = require('../lib/core.cjs');

const MEDIA = process.env.MEDIA_BLOB_TOKEN;
let blob = null;
const B = async () => (blob ||= await import('@vercel/blob'));

async function upload(file) {
  if (!MEDIA) return null;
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

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).end();

  // Simple shared-secret auth for internal calls
  const secret = process.env.RENDER_SECRET;
  if (secret && req.headers['x-render-secret'] !== secret) {
    return res.status(403).json({ error: 'forbidden' });
  }

  let body;
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (e) {
    return res.status(400).json({ error: 'bad json' });
  }

  const { model, format, opts, reverse, outName } = body;
  if (!model) return res.status(400).json({ error: 'model required' });

  const dir = `/tmp/render-${crypto.randomBytes(6).toString('hex')}`;
  fs.mkdirSync(dir, { recursive: true });

  try {
    const nf = require('../lib/nodefilm.cjs');
    const base = String(outName || 'render').replace(/[^a-z0-9_-]+/gi, '-');
    const outFile = path.join(dir, base + '.mp4');

    const t0 = Date.now();
    const r = await nf.render(model, outFile, { format, ...(opts || {}) });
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

    const url = await upload(finalFile);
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
    return res.status(500).json({ error: e.message });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
