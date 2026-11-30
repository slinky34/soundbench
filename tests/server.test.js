'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'soundbench-test-'));
process.env.PORT = '0';
process.env.DATA_DIR = DATA;
process.env.AUTH_USER = 'tester';
process.env.AUTH_PASS = 'secret:with:colons';
const { start, safeName } = require('../server.js');

const AUTH = { Authorization: `Basic ${Buffer.from('tester:secret:with:colons').toString('base64')}` };

// One second of a 440 Hz tone, 16-bit mono 8 kHz.
function wav() {
  const sr = 8000, n = sr, buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sr) * 12000), 44 + i * 2);
  return buf;
}

let server, base;
test.before(async () => { server = await start(); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => { server.close(); fs.rmSync(DATA, { recursive: true, force: true }); });

test('requires auth when configured (health stays open for Docker)', async () => {
  assert.equal((await fetch(`${base}/api/files`)).status, 401);
  assert.equal((await fetch(`${base}/`)).status, 401);
  const bad = await fetch(`${base}/api/files`, { headers: { Authorization: `Basic ${Buffer.from('tester:nope').toString('base64')}` } });
  assert.equal(bad.status, 401);
  assert.equal((await fetch(`${base}/api/files`, { headers: AUTH })).status, 200);
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);
});

test('ffmpeg refuses playlist uploads that point elsewhere', async () => {
  const m3u8 = '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nfile:///etc/passwd\n#EXT-X-ENDLIST\n';
  const up = await fetch(`${base}/api/files?name=evil.m3u8`, { method: 'POST', headers: AUTH, body: m3u8 });
  const meta = await up.json();
  assert.equal(meta.codec, undefined, 'probe must not open the playlist');
  const health = await (await fetch(`${base}/api/health`)).json();
  if (health.ffmpeg) assert.equal((await fetch(`${base}/api/files/${meta.id}/decode`, { headers: AUTH })).status, 422);
  await fetch(`${base}/api/files/${meta.id}`, { method: 'DELETE', headers: AUTH });
});

test('decodes a WAV through ffmpeg when available', async (t) => {
  const health = await (await fetch(`${base}/api/health`)).json();
  if (!health.ffmpeg) return t.skip('ffmpeg not installed');
  const meta = await (await fetch(`${base}/api/files?name=tone.wav`, { method: 'POST', headers: AUTH, body: wav() })).json();
  assert.equal(meta.sampleRate, 8000);
  assert.equal(meta.channels, 1);
  const r = await fetch(`${base}/api/files/${meta.id}/decode`, { headers: AUTH });
  assert.equal(r.status, 200);
  assert.equal(Buffer.from(await r.arrayBuffer()).subarray(0, 4).toString(), 'RIFF');
  await fetch(`${base}/api/files/${meta.id}`, { method: 'DELETE', headers: AUTH });
});

test('serves the editor with security headers', async () => {
  const r = await fetch(`${base}/`, { headers: AUTH });
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Soundbench/);
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
});

test('blocks path traversal for static files', async () => {
  for (const p of ['/..%2fserver.js', '/%2e%2e/package.json', '/js/../../server.js']) {
    const r = await fetch(`${base}${p}`, { headers: AUTH });
    assert.ok([403, 404].includes(r.status), `${p} -> ${r.status}`);
  }
});

test('library: upload, list, fetch with range, rename, replace, delete', async () => {
  const up = await fetch(`${base}/api/files?name=${encodeURIComponent('../../evil tone.wav')}`, { method: 'POST', headers: AUTH, body: wav() });
  assert.equal(up.status, 201);
  const meta = await up.json();
  assert.match(meta.id, /^[a-f0-9]{16}$/);
  assert.ok(!meta.name.includes('/'), 'name is sanitised');
  assert.equal(meta.file, 'audio.wav');

  const list = await (await fetch(`${base}/api/files`, { headers: AUTH })).json();
  assert.equal(list.length, 1);

  const full = await fetch(`${base}/api/files/${meta.id}/audio`, { headers: AUTH });
  assert.equal(full.status, 200);
  assert.equal((await full.arrayBuffer()).byteLength, wav().length);
  const part = await fetch(`${base}/api/files/${meta.id}/audio`, { headers: { ...AUTH, Range: 'bytes=0-3' } });
  assert.equal(part.status, 206);
  assert.equal(Buffer.from(await part.arrayBuffer()).toString(), 'RIFF');

  const ren = await fetch(`${base}/api/files/${meta.id}`, { method: 'PATCH', headers: { ...AUTH, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Renamed.wav' }) });
  assert.equal((await ren.json()).name, 'Renamed.wav');

  const rep = await fetch(`${base}/api/files/${meta.id}`, { method: 'PUT', headers: AUTH, body: wav().subarray(0, 1044) });
  assert.equal((await rep.json()).size, 1044);

  const del = await fetch(`${base}/api/files/${meta.id}`, { method: 'DELETE', headers: AUTH });
  assert.equal(del.status, 200);
  assert.equal((await fetch(`${base}/api/files/${meta.id}`, { headers: AUTH })).status, 404);
});

test('rejects bad ids, empty uploads and cross-origin writes', async () => {
  assert.equal((await fetch(`${base}/api/files/..%2f..%2fetc/audio`, { headers: AUTH })).status, 404);
  assert.equal((await fetch(`${base}/api/files?name=x.wav`, { method: 'POST', headers: AUTH, body: '' })).status, 400);
  const x = await fetch(`${base}/api/files?name=x.wav`, { method: 'POST', headers: { ...AUTH, Origin: 'https://evil.example' }, body: wav() });
  assert.equal(x.status, 403);
  const nul = await fetch(`${base}/api/files?name=x.wav`, { method: 'POST', headers: { ...AUTH, Origin: 'null' }, body: wav() });
  assert.equal(nul.status, 403);
  assert.equal((await fetch(`${base}/%E0%A4%A`, { headers: AUTH })).status, 400);
});

test('export validates the format and reports missing FFmpeg cleanly', async () => {
  const bad = await fetch(`${base}/api/export?format=exe`, { method: 'POST', headers: AUTH, body: wav() });
  assert.equal(bad.status, 400);
  const health = await (await fetch(`${base}/api/health`, { headers: AUTH })).json();
  const r = await fetch(`${base}/api/export?format=flac&name=t`, { method: 'POST', headers: AUTH, body: wav() });
  if (health.ffmpeg) {
    assert.equal(r.status, 200);
    assert.equal(Buffer.from(await r.arrayBuffer()).subarray(0, 4).toString(), 'fLaC');
  } else assert.equal(r.status, 503);
});

test('safeName strips path separators and control characters', () => {
  assert.equal(safeName('a/b\\c.wav'), 'a b c.wav');
  assert.equal(safeName('..'), 'audio');
  assert.equal(safeName('\x00\x01'), 'audio');
});
