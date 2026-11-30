// Soundbench server: static editor, audio library on disk, FFmpeg encode/decode.
// No npm dependencies — Node's standard library only.
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const VERSION = require('./package.json').version;
const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const LIB_DIR = path.join(DATA_DIR, 'library');
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 1024);
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const AUTH_USER = process.env.AUTH_USER || '';
const AUTH_PASS = process.env.AUTH_PASS || '';
const PUBLIC_DIR = path.join(__dirname, 'public');

const EXPORT_FORMATS = {
  mp3: { ext: 'mp3', mime: 'audio/mpeg', args: (o) => ['-c:a', 'libmp3lame', ...(o.vbr ? ['-q:a', String(clampInt(o.vbr, 0, 9))] : ['-b:a', `${clampInt(o.bitrate || 192, 32, 320)}k`])] },
  flac: { ext: 'flac', mime: 'audio/flac', args: (o) => ['-c:a', 'flac', '-compression_level', String(clampInt(o.level ?? 5, 0, 12)), ...(o.bits === 24 ? ['-sample_fmt', 's32'] : ['-sample_fmt', 's16'])] },
  ogg: { ext: 'ogg', mime: 'audio/ogg', args: (o) => ['-c:a', 'libvorbis', '-q:a', String(clampInt(o.quality ?? 6, 0, 10))] },
  opus: { ext: 'opus', mime: 'audio/ogg', args: (o) => ['-c:a', 'libopus', '-b:a', `${clampInt(o.bitrate || 128, 16, 512)}k`] },
  m4a: { ext: 'm4a', mime: 'audio/mp4', args: (o) => ['-c:a', 'aac', '-b:a', `${clampInt(o.bitrate || 192, 32, 512)}k`, '-movflags', '+faststart'] },
  wav: { ext: 'wav', mime: 'audio/wav', args: (o) => ['-c:a', o.bits === 24 ? 'pcm_s24le' : o.bits === 32 ? 'pcm_f32le' : 'pcm_s16le'] },
};

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
const AUDIO_MIME = { '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.aif': 'audio/aiff', '.aiff': 'audio/aiff', '.wma': 'audio/x-ms-wma', '.webm': 'audio/webm' };

function clampInt(v, lo, hi) { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo; }

function safeName(name, fallback = 'audio') {
  const base = String(name || '').normalize('NFKC').replace(/[\\/\x00-\x1f\x7f<>:"|?*]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  return base && base !== '.' && base !== '..' ? base : fallback;
}

const isId = (id) => /^[a-f0-9]{16}$/.test(id);

// ---------- ffmpeg ----------
// Uploaded files are untrusted. Only let FFmpeg read local files with ordinary audio/video demuxers,
// so playlists (HLS, concat, etc.) can't make it fetch URLs or read other files on the server.
const SAFE_INPUT = [
  '-protocol_whitelist', 'file',
  '-format_whitelist', 'wav,w64,rf64,mp3,flac,ogg,mov,mp4,m4a,3gp,3g2,mj2,aac,aiff,caf,asf,matroska,webm,au,ac3,eac3,dts,amr,ape,wv,tta,mpc,mpc8,avi,flv,mpeg,mpegts,voc,s16le,f32le',
];
let ffmpegAvailable = null;
function checkFfmpeg() {
  return new Promise((resolve) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-version'], { stdio: 'ignore' });
    p.on('error', () => resolve(false));
    p.on('close', (code) => resolve(code === 0));
  });
}

// Runs ffmpeg with input from a file, writes output to a file. Rejects with stderr tail.
function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    p.on('error', (e) => reject(new Error(`ffmpeg could not start: ${e.message}`)));
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `ffmpeg exited with ${code}`))));
  });
}

// Reads sample rate / channels / duration / codec from ffmpeg's stream banner.
function probe(file) {
  return new Promise((resolve) => {
    if (!ffmpegAvailable) return resolve({});
    const p = spawn(FFMPEG, ['-hide_banner', '-nostdin', ...SAFE_INPUT, '-i', file], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; if (err.length > 20000) err = err.slice(-20000); });
    p.on('error', () => resolve({}));
    p.on('close', () => {
      const info = {};
      const a = /Stream #\S+.*?: Audio: ([^,\s]+)[^,]*, (\d+) Hz, ([^,]+)/.exec(err);
      if (a) {
        info.codec = a[1];
        info.sampleRate = Number(a[2]);
        const ch = a[3].trim();
        info.channels = ch === 'mono' ? 1 : ch === 'stereo' ? 2 : Number((/(\d+)/.exec(ch) || [])[1]) || (/5\.1/.test(ch) ? 6 : /7\.1/.test(ch) ? 8 : undefined);
      }
      const d = /Duration: (\d+):(\d+):([\d.]+)/.exec(err);
      if (d) info.duration = Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]);
      resolve(info);
    });
  });
}

// ---------- library ----------
async function readMeta(id) {
  if (!isId(id)) return null;
  try { return JSON.parse(await fsp.readFile(path.join(LIB_DIR, id, 'meta.json'), 'utf8')); } catch { return null; }
}

async function listLibrary() {
  let dirs = [];
  try { dirs = await fsp.readdir(LIB_DIR); } catch { return []; }
  const items = (await Promise.all(dirs.filter(isId).map(readMeta))).filter(Boolean);
  return items.sort((a, b) => b.updated.localeCompare(a.updated));
}

async function saveToLibrary(srcPath, name, extra = {}) {
  const id = crypto.randomBytes(8).toString('hex');
  const dir = path.join(LIB_DIR, id);
  await fsp.mkdir(dir, { recursive: true });
  const ext = (path.extname(name).toLowerCase().match(/^\.[a-z0-9]{1,5}$/) || [''])[0];
  const file = `audio${ext}`;
  await fsp.rename(srcPath, path.join(dir, file)).catch(async () => { await fsp.copyFile(srcPath, path.join(dir, file)); await fsp.rm(srcPath, { force: true }); });
  const { size } = await fsp.stat(path.join(dir, file));
  const now = new Date().toISOString();
  const meta = { id, name, file, size, created: now, updated: now, ...(await probe(path.join(dir, file))), ...extra };
  await fsp.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
  return meta;
}

// ---------- http helpers ----------
function send(res, status, body, headers = {}) {
  const isJson = typeof body === 'object' && !Buffer.isBuffer(body);
  const data = isJson ? JSON.stringify(body) : body;
  res.writeHead(status, { 'Content-Type': isJson ? 'application/json' : 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(data), ...headers });
  res.end(data);
}
const fail = (res, status, message) => send(res, status, { error: message });

function tmpFile(ext = '') { return path.join(DATA_DIR, 'tmp', `${crypto.randomBytes(8).toString('hex')}${ext}`); }

// Streams the request body to a temp file, enforcing the size limit.
function receiveBody(req, ext = '') {
  return new Promise((resolve, reject) => {
    const limit = MAX_UPLOAD_MB * 1024 * 1024;
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > limit) return reject(Object.assign(new Error(`File is larger than the ${MAX_UPLOAD_MB} MB limit`), { status: 413 }));
    const file = tmpFile(ext);
    const out = fs.createWriteStream(file);
    let total = 0;
    let done = false;
    const abort = (e) => { if (done) return; done = true; out.destroy(); fsp.rm(file, { force: true }); reject(e); };
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) { req.unpipe(out); abort(Object.assign(new Error(`File is larger than the ${MAX_UPLOAD_MB} MB limit`), { status: 413 })); req.resume(); }
    });
    req.on('error', abort);
    out.on('error', abort);
    out.on('finish', () => { if (done) return; done = true; total ? resolve(file) : (fsp.rm(file, { force: true }), reject(Object.assign(new Error('Empty upload'), { status: 400 }))); });
    req.pipe(out);
  });
}

function sendFile(req, res, file, mime, downloadName) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return fail(res, 404, 'Not found');
    const headers = { 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
    if (downloadName) headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : st.size - Number(range[2]);
      let end = range[1] && range[2] ? Number(range[2]) : st.size - 1;
      start = Math.max(0, start); end = Math.min(st.size - 1, end);
      if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, 'Content-Length': st.size });
    fs.createReadStream(file).pipe(res);
  });
}

function authorized(req) {
  if (!AUTH_USER || !AUTH_PASS) return true;
  const m = /^Basic (.+)$/.exec(req.headers.authorization || '');
  if (!m) return false;
  const [u, ...rest] = Buffer.from(m[1], 'base64').toString().split(':');
  const p = rest.join(':');
  const eq = (a, b) => { const x = Buffer.from(a); const y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  return eq(u, AUTH_USER) & eq(p, AUTH_PASS) ? true : false;
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; media-src 'self' blob:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
};

// ---------- routes ----------
async function handle(req, res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean);

  // Health is open so Docker's healthcheck works with a password set. It reveals nothing about files.
  if (url.pathname === '/api/health' && req.method === 'GET') return send(res, 200, { ok: true, version: VERSION, ffmpeg: ffmpegAvailable, maxUploadMb: MAX_UPLOAD_MB, formats: Object.keys(EXPORT_FORMATS) });

  if (!authorized(req)) return send(res, 401, 'Authentication required', { 'WWW-Authenticate': 'Basic realm="Soundbench", charset="UTF-8"' });

  // Same-origin check for state-changing requests (defence against CSRF).
  if (!['GET', 'HEAD'].includes(req.method)) {
    const origin = req.headers.origin;
    let host = null;
    try { host = origin ? new URL(origin).host : req.headers.host; } catch { /* "null" or malformed */ }
    if (host !== req.headers.host) return fail(res, 403, 'Cross-origin request refused');
  }

  if (parts[0] === 'api') {

    if (parts[1] === 'files' && parts.length === 2) {
      if (req.method === 'GET') return send(res, 200, await listLibrary());
      if (req.method === 'POST') {
        const name = safeName(url.searchParams.get('name'), 'Untitled.wav');
        const src = await receiveBody(req, path.extname(name));
        return send(res, 201, await saveToLibrary(src, name));
      }
    }

    if (parts[1] === 'files' && isId(parts[2] || '')) {
      const meta = await readMeta(parts[2]);
      if (!meta) return fail(res, 404, 'File not found');
      const dir = path.join(LIB_DIR, meta.id);
      const audioPath = path.join(dir, meta.file);

      if (parts.length === 3) {
        if (req.method === 'GET') return send(res, 200, meta);
        if (req.method === 'DELETE') { await fsp.rm(dir, { recursive: true, force: true }); return send(res, 200, { ok: true }); }
        if (req.method === 'PATCH') {
          const tmp = await receiveBody(req);
          let body = {};
          try { body = JSON.parse(await fsp.readFile(tmp, 'utf8')); } catch { return fail(res, 400, 'Invalid JSON'); } finally { await fsp.rm(tmp, { force: true }); }
          if (body.name) meta.name = safeName(body.name, meta.name);
          meta.updated = new Date().toISOString();
          await fsp.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
          return send(res, 200, meta);
        }
        if (req.method === 'PUT') {
          // Replace the audio in place (Save over an existing library item).
          const src = await receiveBody(req, path.extname(meta.file));
          await fsp.rename(src, audioPath).catch(async () => { await fsp.copyFile(src, audioPath); await fsp.rm(src, { force: true }); });
          meta.size = (await fsp.stat(audioPath)).size;
          Object.assign(meta, await probe(audioPath));
          meta.updated = new Date().toISOString();
          await fsp.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
          return send(res, 200, meta);
        }
      }
      if (parts[3] === 'audio' && req.method === 'GET') {
        return sendFile(req, res, audioPath, AUDIO_MIME[path.extname(meta.file).toLowerCase()] || 'application/octet-stream', url.searchParams.has('download') ? meta.name : null);
      }
      if (parts[3] === 'decode' && req.method === 'GET') {
        // For formats the browser can't decode itself: convert to 32-bit float WAV.
        if (!ffmpegAvailable) return fail(res, 503, 'FFmpeg is not installed on the server');
        const out = tmpFile('.wav');
        try {
          await runFfmpeg([...SAFE_INPUT, '-i', audioPath, '-vn', '-c:a', 'pcm_f32le', '-f', 'wav', out]);
          res.on('close', () => fsp.rm(out, { force: true }));
          return sendFile(req, res, out, 'audio/wav');
        } catch (e) { await fsp.rm(out, { force: true }); return fail(res, 422, `Could not decode this file: ${e.message}`); }
      }
    }

    if (parts[1] === 'export' && req.method === 'POST') {
      // Body: a WAV rendered by the editor. Query: format, bitrate, vbr, quality, level, bits, rate, name, save, replace.
      const fmt = EXPORT_FORMATS[url.searchParams.get('format')];
      if (!fmt) return fail(res, 400, 'Unknown export format');
      if (!ffmpegAvailable) return fail(res, 503, 'FFmpeg is not installed on the server');
      const q = Object.fromEntries(url.searchParams);
      const opts = { bitrate: q.bitrate && Number(q.bitrate), vbr: q.vbr && Number(q.vbr), quality: q.quality && Number(q.quality), level: q.level && Number(q.level), bits: q.bits && Number(q.bits) };
      const rate = q.rate ? clampInt(q.rate, 8000, 192000) : null;
      const baseName = safeName(q.name, 'Untitled').replace(/\.[a-z0-9]{1,5}$/i, '');
      const fileName = `${baseName}.${fmt.ext}`;
      const src = await receiveBody(req, '.wav');
      const out = tmpFile(`.${fmt.ext}`);
      const meta = [];
      for (const key of ['title', 'artist', 'album', 'comment', 'date', 'genre']) if (q[`tag_${key}`]) meta.push('-metadata', `${key}=${String(q[`tag_${key}`]).slice(0, 500)}`);
      try {
        await runFfmpeg([...SAFE_INPUT, '-f', 'wav', '-i', src, '-vn', ...(rate ? ['-ar', String(rate)] : []), ...fmt.args(opts), ...meta, out]);
      } catch (e) {
        await fsp.rm(out, { force: true });
        return fail(res, 422, `Export failed: ${e.message}`);
      } finally { await fsp.rm(src, { force: true }); }

      if (q.replace && isId(q.replace)) {
        const m = await readMeta(q.replace);
        if (!m) { await fsp.rm(out, { force: true }); return fail(res, 404, 'File not found'); }
        const d = path.join(LIB_DIR, m.id);
        await fsp.rm(path.join(d, m.file), { force: true });
        m.file = `audio.${fmt.ext}`; m.name = fileName;
        await fsp.rename(out, path.join(d, m.file)).catch(async () => { await fsp.copyFile(out, path.join(d, m.file)); await fsp.rm(out, { force: true }); });
        m.size = (await fsp.stat(path.join(d, m.file))).size; m.updated = new Date().toISOString();
        Object.assign(m, await probe(path.join(d, m.file)));
        await fsp.writeFile(path.join(d, 'meta.json'), JSON.stringify(m, null, 2));
        return send(res, 200, m);
      }
      if (q.save === '1') return send(res, 201, await saveToLibrary(out, fileName));
      res.on('close', () => fsp.rm(out, { force: true }));
      return sendFile(req, res, out, fmt.mime, fileName);
    }

    return fail(res, 404, 'Unknown API route');
  }

  // Static files
  if (!['GET', 'HEAD'].includes(req.method)) return fail(res, 405, 'Method not allowed');
  let rel;
  try { rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, ''); } catch { return fail(res, 400, 'Bad path'); }
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return fail(res, 403, 'Forbidden');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return fail(res, 404, 'Not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

function createServer() {
  return http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (res.headersSent) return res.destroy();
      fail(res, e.status || 500, e.status ? e.message : 'Internal error');
      if (!e.status) console.error(e);
    });
  });
}

async function start() {
  await fsp.mkdir(LIB_DIR, { recursive: true });
  await fsp.rm(path.join(DATA_DIR, 'tmp'), { recursive: true, force: true });
  await fsp.mkdir(path.join(DATA_DIR, 'tmp'), { recursive: true });
  ffmpegAvailable = await checkFfmpeg();
  if (!ffmpegAvailable) console.warn('FFmpeg not found: MP3/FLAC/OGG export and decoding of uncommon formats are disabled.');
  if (!AUTH_USER || !AUTH_PASS) console.warn('AUTH_USER/AUTH_PASS not set: anyone who can reach this port can use Soundbench.');
  const server = createServer();
  server.requestTimeout = 0; // large uploads
  await new Promise((r) => server.listen(PORT, r));
  console.log(`Soundbench ${VERSION} listening on :${server.address().port} (data: ${DATA_DIR})`);
  return server;
}

if (require.main === module) {
  start().catch((e) => { console.error(e); process.exit(1); });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
}

module.exports = { start, safeName, EXPORT_FORMATS };
