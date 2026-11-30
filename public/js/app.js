import * as D from './dsp.js';
import { encodeWav, sniffSampleRate } from './wav.js';
import { WaveView, formatTime } from './view.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); for (const k of kids) n.append(k); return n; };

// ---------------- state ----------------
const state = {
  doc: null, name: '', libId: null, libMeta: null, dirty: false,
  undo: [], redo: [], clipboard: null, loop: false, server: { ffmpeg: false, formats: [] },
};
const MAX_UNDO = 40;

const view = new WaveView({
  main: $('wave'), ruler: $('ruler'), overview: $('overview'),
  onChange: () => updateInfo(),
  onMarkerClick: (i) => { view.setCursor(view.markers[i].at); },
  onMarkerMenu: (i) => markerMenu(i),
});

// ---------------- utilities ----------------
let toastTimer;
function toast(msg, error = false) {
  const t = $('toast'); t.textContent = msg; t.classList.toggle('error', error); t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), error ? 6000 : 3000);
  $('stMsg').textContent = msg;
}
async function busy(text, fn) {
  $('busyText').textContent = text; $('busy').hidden = false;
  await new Promise((r) => setTimeout(r, 20));
  try { return await fn(); } finally { $('busy').hidden = true; }
}
const store = {
  get(k, d) { try { const v = localStorage.getItem(`sb.${k}`); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(`sb.${k}`, JSON.stringify(v)); } catch { /* private mode */ } },
};
const fmtBytes = (n) => (n > 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const fmtDb = (db) => (Number.isFinite(db) ? `${db.toFixed(2)} dB` : '-∞ dB');
const sr = () => state.doc?.sampleRate || 44100;
const t = (samples) => formatTime(samples / sr(), sr());

async function api(path, opts = {}) {
  const res = await fetch(path, opts);
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try { msg = (await res.json()).error || msg; } catch { /* not JSON */ }
    throw new Error(msg);
  }
  return res;
}

// Upload with progress (fetch has no upload progress).
function upload(url, body, method = 'POST', label = 'Uploading') {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open(method, url);
    x.upload.onprogress = (e) => { if (e.lengthComputable) $('busyText').textContent = `${label}… ${Math.round((e.loaded / e.total) * 100)}%`; };
    x.onload = () => { let j = {}; try { j = JSON.parse(x.responseText); } catch { /* empty */ } x.status < 300 ? resolve(j) : reject(new Error(j.error || `Upload failed (${x.status})`)); };
    x.onerror = () => reject(new Error('Network error while uploading'));
    x.send(body);
  });
}

// ---------------- document & history ----------------
function range() {
  if (!state.doc) return null;
  return view.sel ? [view.sel.a, view.sel.b, true] : [0, D.docLength(state.doc), false];
}

function commit(doc, label, { sel, keepSel = true, markers } = {}) {
  state.undo.push({ doc: state.doc, markers: view.markers.map((m) => ({ ...m })), sel: view.sel, cursor: view.cursor, label });
  if (state.undo.length > MAX_UNDO) state.undo.shift();
  state.redo = [];
  state.doc = doc;
  if (markers) view.markers = markers;
  setDirty(true);
  player.invalidate();
  view.setDoc(doc, { keepView: true });
  if (sel !== undefined) view.setSelection(sel ? sel[0] : null, sel ? sel[1] : null);
  else if (!keepSel) view.setSelection(null);
  updateInfo();
  $('stMsg').textContent = label;
}

function undo() {
  const u = state.undo.pop(); if (!u) return;
  state.redo.push({ doc: state.doc, markers: view.markers, sel: view.sel, cursor: view.cursor, label: u.label });
  restore(u); toast(`Undo: ${u.label}`);
}
function redo() {
  const r = state.redo.pop(); if (!r) return;
  state.undo.push({ doc: state.doc, markers: view.markers, sel: view.sel, cursor: view.cursor, label: r.label });
  restore(r); toast(`Redo: ${r.label}`);
}
function restore(s) {
  player.stop(); state.doc = s.doc; view.markers = s.markers; player.invalidate();
  view.setDoc(s.doc, { keepView: true });
  if (s.sel) view.setSelection(s.sel.a, s.sel.b); else view.setCursor(s.cursor);
  setDirty(true); updateInfo();
}

function setDirty(d) { state.dirty = d; $('fileName').classList.toggle('dirty', d && !!state.doc); }

function loadDoc(doc, name, meta = null) {
  player.stop();
  state.doc = doc; state.name = name; state.libId = meta?.id || null; state.libMeta = meta;
  state.undo = []; state.redo = []; view.markers = []; view.sel = null; view.cursor = 0;
  player.invalidate();
  view.setDoc(doc);
  $('empty').hidden = true;
  $('fileName').textContent = name; $('fileName').title = name;
  document.title = `${name} — Soundbench`;
  setDirty(false); updateInfo();
}

// Markers shift when audio before them is removed or inserted.
function shiftMarkers(at, removed, inserted) {
  return view.markers.flatMap((m) => {
    if (m.at < at) return [m];
    if (m.at < at + removed) return [];
    return [{ ...m, at: m.at - removed + inserted }];
  });
}

// ---------------- playback ----------------
const player = {
  ctx: null, src: null, buffer: null, startedAt: 0, from: 0, to: 0, raf: 0, analysers: [], previewing: false,
  ensure() {
    if (!this.ctx || this.ctx.state === 'closed') {
      this.ctx = new AudioContext({ latencyHint: 'interactive' });
      this.splitter = this.ctx.createChannelSplitter(2);
      this.analysers = [0, 1].map(() => { const a = this.ctx.createAnalyser(); a.fftSize = 1024; return a; });
      this.analysers.forEach((a, i) => this.splitter.connect(a, i));
      this.out = this.ctx.createGain(); this.out.connect(this.ctx.destination); this.out.connect(this.splitter);
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  },
  invalidate() { this.buffer = null; },
  get playing() { return !!this.src; },
  play(from, to, { loop = false, doc = state.doc, preview = false, offset = 0 } = {}) {
    this.stop(false);
    const ctx = this.ensure();
    const buffer = preview ? D.toAudioBuffer(doc, ctx) : (this.buffer ||= D.toAudioBuffer(doc, ctx));
    const src = ctx.createBufferSource(); src.buffer = buffer;
    src.connect(this.out);
    const dur = (to - from) / doc.sampleRate;
    if (loop) { src.loop = true; src.loopStart = from / doc.sampleRate; src.loopEnd = to / doc.sampleRate; src.start(0, from / doc.sampleRate); }
    else src.start(0, from / doc.sampleRate, dur);
    src.onended = () => { if (this.src === src) this.stop(false); };
    Object.assign(this, { src, startedAt: ctx.currentTime, from, to, loop, previewing: preview, offset, sr: doc.sampleRate });
    $('playBtn').textContent = '❚❚'; $('playBtn').setAttribute('aria-label', 'Pause');
    this.tick();
  },
  position() {
    if (!this.src) return null;
    let p = (this.ctx.currentTime - this.startedAt) * this.sr;
    if (this.loop) { const len = this.to - this.from; p = len > 0 ? p % len : 0; }
    return Math.min(this.to, this.from + p);
  },
  stop(returnToStart = false) {
    if (this.src) { const s = this.src; this.src = null; try { s.stop(); } catch { /* already stopped */ } }
    cancelAnimationFrame(this.raf);
    this.previewing = false;
    view.setPlayhead(null);
    $('playBtn').textContent = '▶'; $('playBtn').setAttribute('aria-label', 'Play');
    drawMeter(null);
    updateInfo();
    $('dlgPreview').textContent = 'Preview';
  },
  tick() {
    const p = this.position();
    if (p != null && !this.previewing) { view.setPlayhead(p); $('clock').textContent = t(p); }
    else if (p != null && this.previewing) $('clock').textContent = formatTime((p - this.from) / this.sr + (this.offset || 0), this.sr);
    drawMeter(this.analysers);
    if (this.src) this.raf = requestAnimationFrame(() => this.tick());
  },
};

const meterHold = [0, 0];
function drawMeter(analysers) {
  const c = $('meter'); const g = c.getContext('2d'); const dpr = window.devicePixelRatio || 1;
  const w = c.clientWidth, h = c.clientHeight;
  if (c.width !== w * dpr) { c.width = w * dpr; c.height = h * dpr; }
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const css = getComputedStyle(document.documentElement);
  g.fillStyle = css.getPropertyValue('--wave-bg'); g.fillRect(0, 0, w, h);
  const buf = new Float32Array(1024);
  [0, 1].forEach((i) => {
    let pk = 0;
    if (analysers) { analysers[i].getFloatTimeDomainData(buf); for (const v of buf) pk = Math.max(pk, Math.abs(v)); }
    const db = D.gainToDb(pk);
    const frac = Math.max(0, Math.min(1, (db + 60) / 60));
    meterHold[i] = analysers ? Math.max(frac, meterHold[i] - 0.01) : 0;
    const y = 3 + i * ((h - 6) / 2 + 1), bh = (h - 8) / 2;
    const grad = g.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, css.getPropertyValue('--accent')); grad.addColorStop(0.85, css.getPropertyValue('--cursor')); grad.addColorStop(1, css.getPropertyValue('--playhead'));
    g.fillStyle = grad; g.fillRect(3, y, (w - 6) * frac, bh);
    g.fillStyle = pk >= 0.999 ? css.getPropertyValue('--playhead') : css.getPropertyValue('--text-dim');
    if (meterHold[i] > 0) g.fillRect(3 + (w - 6) * meterHold[i] - 1, y, 2, bh);
  });
}

function togglePlay() {
  if (!state.doc) return;
  if (player.playing && !player.previewing) { const p = player.position(); player.stop(); view.cursor = Math.round(p); view.redraw(); updateInfo(); return; }
  const len = D.docLength(state.doc);
  if (view.sel) player.play(view.sel.a, view.sel.b, { loop: state.loop });
  else player.play(view.cursor >= len ? 0 : view.cursor, len);
}

// ---------------- info / status ----------------
function updateInfo() {
  const doc = state.doc;
  const cmdsNeedDoc = document.querySelectorAll('[data-cmd]');
  for (const b of cmdsNeedDoc) {
    const c = COMMANDS[b.dataset.cmd];
    if (c) b.disabled = (c.needsDoc && !doc) || (c.needsSel && !view.sel) || (c.enabled && !c.enabled());
  }
  if (!doc) { $('stFormat').textContent = '—'; $('stLength').textContent = '—'; $('stZoom').textContent = '—'; return; }
  if (!player.playing) $('clock').textContent = t(view.cursor);
  $('selInfo').textContent = view.sel ? `${t(view.sel.a)} → ${t(view.sel.b)}  (${t(view.sel.b - view.sel.a)})` : `Cursor ${t(view.cursor)}`;
  const nch = doc.channels.length;
  $('stFormat').textContent = `${doc.sampleRate} Hz · ${nch === 1 ? 'Mono' : nch === 2 ? 'Stereo' : `${nch} ch`} · 32-bit float`;
  $('stLength').textContent = `Length ${t(D.docLength(doc))}`;
  $('stZoom').textContent = `Zoom ${view.spp >= 1 ? `1:${Math.round(view.spp)}` : `${Math.round(1 / view.spp)}:1`}${view.vzoom !== 1 ? ` · V×${view.vzoom.toFixed(1)}` : ''}`;
}

// ---------------- opening ----------------
async function decode(ab, rateHint) {
  const rate = rateHint || sniffSampleRate(ab) || 48000;
  const ctx = new OfflineAudioContext(1, 1, rate);
  return D.fromAudioBuffer(await ctx.decodeAudioData(ab));
}

async function openLibraryItem(meta) {
  if (!(await confirmDiscard())) return;
  await busy(`Opening ${meta.name}…`, async () => {
    let doc;
    try {
      const ab = await (await api(`/api/files/${meta.id}/audio`)).arrayBuffer();
      doc = await decode(ab, meta.sampleRate);
    } catch (e) {
      if (!state.server.ffmpeg) throw new Error(`This browser can't decode ${meta.name}, and FFmpeg isn't available on the server.`);
      $('busyText').textContent = 'Converting with FFmpeg…';
      const ab = await (await api(`/api/files/${meta.id}/decode`)).arrayBuffer();
      doc = await decode(ab, meta.sampleRate);
    }
    loadDoc(doc, meta.name, meta);
    closeLibrary();
    toast(`Opened ${meta.name}`);
  }).catch((e) => toast(e.message, true));
}

async function openLocalFile(file) {
  if (!(await confirmDiscard())) return;
  try {
    const meta = await busy(`Uploading ${file.name}…`, () => upload(`/api/files?name=${encodeURIComponent(file.name)}`, file));
    state.dirty = false;
    await openLibraryItem(meta);
    refreshLibrary();
  } catch (e) {
    // Server unreachable or refused: still let the user edit locally.
    toast(`Not saved to the library (${e.message}). Editing locally.`, true);
    await busy(`Decoding ${file.name}…`, async () => loadDoc(await decode(await file.arrayBuffer()), file.name)).catch((err) => toast(err.message, true));
  }
}

async function confirmDiscard() {
  if (!state.dirty || !state.doc) return true;
  return confirm(`Discard unsaved changes to ${state.name}?`);
}

// ---------------- library ----------------
let libItems = [];
async function refreshLibrary() {
  try { libItems = await (await api('/api/files')).json(); } catch (e) { libItems = []; toast(`Library: ${e.message}`, true); }
  renderLibrary();
}
function renderLibrary() {
  const q = $('libSearch').value.trim().toLowerCase();
  const list = $('libList'); list.replaceChildren();
  const items = libItems.filter((m) => !q || m.name.toLowerCase().includes(q));
  if (!items.length) { list.append(el('li', { className: 'lib-empty', textContent: q ? 'No matches.' : 'No files yet. Upload or open one to add it.' })); return; }
  for (const m of items) {
    const details = [m.duration ? formatTime(m.duration, 1) : null, m.sampleRate ? `${m.sampleRate / 1000} kHz` : null, m.channels ? (m.channels === 1 ? 'mono' : m.channels === 2 ? 'stereo' : `${m.channels} ch`) : null, m.codec, fmtBytes(m.size), new Date(m.updated).toLocaleDateString()].filter(Boolean).join(' · ');
    const open = el('button', { textContent: 'Open', onclick: () => openLibraryItem(m) });
    const ren = el('button', { textContent: '✎', title: 'Rename', onclick: async () => {
      const name = prompt('New name', m.name); if (!name || name === m.name) return;
      try { await api(`/api/files/${m.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) }); if (state.libId === m.id) { state.name = name; $('fileName').textContent = name; } refreshLibrary(); } catch (e) { toast(e.message, true); }
    } });
    const del = el('button', { textContent: '🗑', title: 'Delete from the server', onclick: async () => {
      if (!confirm(`Delete ${m.name} from the server? This can't be undone.`)) return;
      try { await api(`/api/files/${m.id}`, { method: 'DELETE' }); if (state.libId === m.id) { state.libId = null; state.libMeta = null; } refreshLibrary(); toast(`Deleted ${m.name}`); } catch (e) { toast(e.message, true); }
    } });
    const li = el('li', { className: state.libId === m.id ? 'current' : '' },
      el('span', { className: 'lib-name', textContent: m.name, title: m.name, ondblclick: () => openLibraryItem(m) }),
      el('span', { className: 'lib-actions' }, open, el('button', { textContent: '↓', title: 'Download original', onclick: () => { location.href = `/api/files/${m.id}/audio?download`; } }), ren, del),
      el('span', { className: 'lib-meta', textContent: details }));
    list.append(li);
  }
}
function openLibrary() { $('library').hidden = false; refreshLibrary(); $('libSearch').focus(); }
function closeLibrary() { $('library').hidden = true; }

// ---------------- export / save ----------------
const LOSSLESS = new Set(['wav', 'flac']);
async function renderExport(doc, o) {
  if (o.channels === 'mono' && doc.channels.length > 1) doc = D.convertChannels(doc, { mode: 'mono' });
  if (o.channels === 'stereo' && doc.channels.length === 1) doc = D.convertChannels(doc, { mode: 'stereo' });
  if (o.format === 'wav') {
    if (o.rate && o.rate !== doc.sampleRate) doc = await D.resample(doc, o.rate);
    return encodeWav(doc, { bits: o.bits, dither: o.dither });
  }
  return encodeWav(doc, { bits: 32 }); // float WAV goes to the server for encoding
}
function exportQuery(o, name, extra = {}) {
  const q = new URLSearchParams({ format: o.format, name });
  if (o.rate) q.set('rate', o.rate);
  if (o.format === 'mp3') o.mp3Mode === 'vbr' ? q.set('vbr', o.vbr) : q.set('bitrate', o.bitrate);
  if (['opus', 'm4a'].includes(o.format)) q.set('bitrate', o.bitrate);
  if (o.format === 'ogg') q.set('quality', o.quality);
  if (o.format === 'flac') { q.set('level', o.level); q.set('bits', o.bits === 24 ? 24 : 16); }
  for (const k of ['title', 'artist', 'album', 'comment']) if (o[k]) q.set(`tag_${k}`, o[k]);
  for (const [k, v] of Object.entries(extra)) q.set(k, v);
  return `/api/export?${q}`;
}
function download(blob, name) {
  const a = el('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
const baseName = () => (state.name || 'Untitled').replace(/\.[a-z0-9]{1,5}$/i, '');

async function doExport(o) {
  let doc = state.doc;
  if (o.scope === 'selection' && view.sel) doc = D.slice(doc, view.sel.a, view.sel.b);
  const name = `${o.fileName || baseName()}.${o.format}`;
  await busy('Rendering…', async () => {
    const wav = await renderExport(doc, o);
    if (o.format === 'wav') {
      if (o.dest === 'download') download(wav, name);
      else { const m = await upload(`/api/files?name=${encodeURIComponent(name)}`, wav, 'POST', 'Saving'); toast(`Saved ${m.name} to the library`); refreshLibrary(); return; }
    } else {
      $('busyText').textContent = `Encoding ${o.format.toUpperCase()}…`;
      if (o.dest === 'download') {
        const res = await api(exportQuery(o, name), { method: 'POST', body: wav });
        download(await res.blob(), name);
      } else { const m = await upload(exportQuery(o, name, { save: '1' }), wav, 'POST', 'Encoding'); toast(`Saved ${m.name} to the library`); refreshLibrary(); return; }
    }
    toast(`Exported ${name}`);
  }).catch((e) => toast(e.message, true));
}

// Save: write back to the same library item, in its original format where possible.
async function save() {
  if (!state.doc) return;
  if (!state.libId) return COMMANDS.export.run();
  const ext = (state.libMeta?.file || '').split('.').pop().toLowerCase();
  const codec = state.libMeta?.codec || '';
  const fmt = ['wav', 'mp3', 'flac', 'ogg', 'opus', 'm4a'].includes(ext) ? ext : 'wav';
  const prefs = store.get('export', {});
  const o = { ...EXPORT_DEFAULTS, ...prefs, format: fmt, rate: 0, channels: 'keep', bits: fmt === 'wav' ? (codec.includes('s24') ? 24 : codec.includes('f32') ? 32 : 16) : (codec.includes('s32') || prefs.bits === 24 ? 24 : 16) };
  if (!LOSSLESS.has(fmt) && !state.server.ffmpeg) return toast('Saving this format needs FFmpeg on the server. Use Export → WAV instead.', true);
  await busy('Saving…', async () => {
    const wav = await renderExport(state.doc, o);
    const name = state.name.replace(/\.[a-z0-9]{1,5}$/i, '') + `.${fmt}`;
    let m;
    if (fmt === 'wav') m = await upload(`/api/files/${state.libId}`, wav, 'PUT', 'Saving');
    else m = await upload(exportQuery(o, name, { replace: state.libId }), wav, 'POST', 'Saving');
    state.libMeta = m; state.name = m.name; $('fileName').textContent = m.name;
    setDirty(false);
    toast(`Saved ${m.name}${LOSSLESS.has(fmt) ? '' : ` (re-encoded as ${fmt.toUpperCase()})`}`);
  }).catch((e) => toast(e.message, true));
}

// ---------------- dialogs ----------------
// A param: { key, label, type: range|number|select|check|text|section|eq, min, max, step, unit, options, show(p) }
let dlgState = null;
function openDialog({ id, title, params, defaults, presets, note, okLabel = 'Apply', preview, onApply, custom }) {
  const saved = id ? store.get(`p.${id}`, {}) : {};
  const p = structuredClone({ ...defaults, ...saved });
  const body = $('dlgBody'); body.replaceChildren();
  $('dlgTitle').textContent = title;
  $('dlgNote').textContent = typeof note === 'function' ? note() : note || '';
  $('dlgOk').textContent = okLabel;
  $('dlgOk').hidden = !onApply;
  $('dlgCancel').textContent = onApply ? 'Cancel' : 'Close';
  $('dlgPreview').hidden = !preview;
  const rows = [];

  const presetsBox = $('dlgPresets'); presetsBox.replaceChildren();
  if (presets) {
    const sel = el('select', { 'aria-label': 'Preset' }, el('option', { value: '', textContent: '— Preset —' }), ...Object.keys(presets).map((k) => el('option', { value: k, textContent: k })));
    sel.onchange = () => { if (!sel.value) return; Object.assign(p, structuredClone({ ...defaults, ...presets[sel.value] })); render(); };
    presetsBox.append(el('label', { textContent: 'Preset' }), sel, el('button', { type: 'button', textContent: 'Reset', onclick: () => { Object.assign(p, structuredClone(defaults)); sel.value = ''; render(); } }));
  }

  function render() {
    body.replaceChildren(); rows.length = 0;
    if (custom) custom(body, p);
    for (const prm of params || []) {
      if (prm.show && !prm.show(p)) continue;
      if (prm.type === 'section') { body.append(el('div', { className: 'section', textContent: prm.label })); continue; }
      if (prm.type === 'eq') {
        const box = el('div', { className: 'eq' });
        prm.bands.forEach((f, i) => {
          const v = el('div', { className: 'eq-val', textContent: `${p[prm.key][i] > 0 ? '+' : ''}${p[prm.key][i]}` });
          const r = el('input', { type: 'range', min: -15, max: 15, step: 0.5, value: p[prm.key][i], 'aria-label': `${f} Hz` });
          r.oninput = () => { p[prm.key][i] = Number(r.value); v.textContent = `${p[prm.key][i] > 0 ? '+' : ''}${p[prm.key][i]}`; };
          box.append(el('div', {}, v, r, el('div', { textContent: f >= 1000 ? `${f / 1000}k` : String(f) })));
        });
        body.append(box); continue;
      }
      const id = `f_${prm.key}`;
      const label = el('label', { htmlFor: id, textContent: prm.label });
      if (prm.type === 'check') {
        const c = el('input', { type: 'checkbox', id, checked: !!p[prm.key] });
        c.onchange = () => { p[prm.key] = c.checked; if (params.some((x) => x.show)) render(); };
        body.append(el('span'), el('label', { className: 'check' }, c, prm.label)); continue;
      }
      if (prm.type === 'select') {
        const s = el('select', { id }, ...prm.options.map(([v, l]) => el('option', { value: v, textContent: l, selected: String(p[prm.key]) === String(v) })));
        s.onchange = () => { p[prm.key] = typeof prm.options[0][0] === 'number' ? Number(s.value) : s.value; if (params.some((x) => x.show)) render(); };
        body.append(label, s, el('span')); continue;
      }
      if (prm.type === 'text') {
        const i = el('input', { type: 'text', id, value: p[prm.key] ?? '', placeholder: prm.placeholder || '' });
        i.oninput = () => { p[prm.key] = i.value; };
        body.append(label, i, el('span')); continue;
      }
      // range with a numeric box beside it
      const r = el('input', { type: 'range', id, min: prm.min, max: prm.max, step: prm.step ?? 1, value: p[prm.key] });
      const n = el('input', { type: 'number', min: prm.min, max: prm.max, step: prm.step ?? 1, value: p[prm.key], 'aria-label': prm.label });
      const unit = el('span', { textContent: prm.unit ? ` ${prm.unit}` : '' });
      r.oninput = () => { p[prm.key] = Number(r.value); n.value = r.value; };
      n.oninput = () => { const v = Number(n.value); if (Number.isFinite(v)) { p[prm.key] = v; r.value = v; } };
      body.append(label, r, el('span', { className: 'val' }, n, unit));
    }
  }
  render();

  dlgState = { p, preview };
  const dlg = $('dlg');
  dlg.onclose = async () => {
    if (player.previewing) player.stop();
    const st = dlgState; dlgState = null;
    if (dlg.returnValue !== 'ok' || !onApply) return;
    if (id) store.set(`p.${id}`, st.p);
    try { await onApply(st.p); } catch (e) { toast(e.message, true); console.error(e); }
  };
  dlg.returnValue = '';
  dlg.showModal();
}

$('dlgPreview').onclick = async () => {
  if (!dlgState?.preview) return;
  if (player.previewing) { player.stop(); return; }
  try {
    const [a, b] = range();
    const s = view.sel ? a : view.cursor >= b ? 0 : view.cursor;
    const e = Math.min(view.sel ? b : D.docLength(state.doc), s + Math.round(sr() * 15)); // preview up to 15 s
    $('dlgPreview').textContent = 'Rendering…';
    const out = await dlgState.preview(dlgState.p, s, e);
    player.play(0, D.docLength(out), { doc: out, preview: true, offset: s / sr() });
    $('dlgPreview').textContent = 'Stop';
  } catch (err) { $('dlgPreview').textContent = 'Preview'; toast(err.message, true); }
};

// Effect commands share the shape: params + a function (doc, s, e, p) => doc|Promise<doc>.
function processCommand(id, title, params, defaults, fn, { presets, note, tail = false, label } = {}) {
  return {
    needsDoc: true,
    run: () => {
      const [, , hasSel] = range();
      const allParams = tail ? [...params, { key: 'spillTail', type: 'check', label: 'Let the tail ring past the selection' }] : params;
      openDialog({
        id, title, params: allParams, defaults: tail ? { spillTail: true, ...defaults } : defaults, presets,
        note: () => `${note ? `${note} ` : ''}Applies to ${hasSel ? 'the selection' : 'the whole file'}.`,
        preview: async (p, s, e) => {
          const seg = D.slice(state.doc, s, e);
          const r = await fn(seg, 0, D.docLength(seg), p);
          return r.doc || r;
        },
        onApply: async (p) => {
          const [a, b] = range();
          await busy(`${title.replace('…', '')}…`, async () => {
            const r = await fn(state.doc, a, b, p);
            const doc = r.doc || r;
            const newB = a + (b - a) + (D.docLength(doc) - D.docLength(state.doc));
            commit(doc, label ? label(p, r) : title.replace('…', ''), { sel: hasSel ? [a, tail && p.spillTail ? b : Math.max(a, Math.min(newB, D.docLength(doc)))] : null });
            if (r.message) toast(r.message);
          });
        },
      });
    },
  };
}

function quick(label, fn, needsSel = false) {
  return { needsDoc: true, needsSel, run: () => { const [a, b, hasSel] = range(); commit(fn(state.doc, a, b), label, { sel: hasSel ? [a, b] : null }); } };
}

const EXPORT_DEFAULTS = { scope: 'all', format: 'wav', bits: 16, dither: true, rate: 0, channels: 'keep', mp3Mode: 'cbr', bitrate: 192, vbr: 2, quality: 6, level: 5, dest: 'download', title: '', artist: '', album: '', comment: '', fileName: '' };

function markerMenu(i) {
  const m = view.markers[i];
  const label = prompt(`Marker at ${t(m.at)}. Rename it, or clear the name and press OK to delete it.`, m.label || `Marker ${i + 1}`);
  if (label === null) return;
  const markers = view.markers.map((x) => ({ ...x }));
  if (label.trim() === '') markers.splice(i, 1); else markers[i].label = label.trim();
  view.markers = markers; view.redraw();
}

const COMMANDS = {
  // file
  open: { run: () => $('fileInput').click() },
  upload: { run: () => $('fileInput').click() },
  library: { run: openLibrary },
  closeLibrary: { run: closeLibrary },
  new: { run: async () => {
    if (!(await confirmDiscard())) return;
    openDialog({
      id: 'new', title: 'New file', okLabel: 'Create',
      params: [
        { key: 'rate', label: 'Sample rate', type: 'select', options: [[22050, '22,050 Hz'], [32000, '32,000 Hz'], [44100, '44,100 Hz'], [48000, '48,000 Hz'], [88200, '88,200 Hz'], [96000, '96,000 Hz']] },
        { key: 'channels', label: 'Channels', type: 'select', options: [[1, 'Mono'], [2, 'Stereo']] },
        { key: 'seconds', label: 'Length', type: 'range', min: 1, max: 600, step: 1, unit: 's' },
      ],
      defaults: { rate: 48000, channels: 2, seconds: 10 },
      onApply: (p) => loadDoc(D.emptyDoc(p.rate, p.channels, p.rate * p.seconds), 'Untitled.wav'),
    });
  } },
  save: { needsDoc: true, run: save },
  export: { needsDoc: true, run: () => {
    const hasSel = !!view.sel;
    const ff = state.server.ffmpeg;
    const formats = [['wav', 'WAV (uncompressed)'], ...(ff ? [['flac', 'FLAC (lossless)'], ['mp3', 'MP3'], ['ogg', 'Ogg Vorbis'], ['opus', 'Opus'], ['m4a', 'M4A / AAC']] : [])];
    const prefs = store.get('export', {});
    openDialog({
      title: 'Export', okLabel: 'Export',
      defaults: { ...EXPORT_DEFAULTS, ...prefs, scope: hasSel ? 'selection' : 'all', fileName: baseName(), format: formats.some(([f]) => f === prefs.format) ? prefs.format : 'wav' },
      note: ff ? '' : 'FFmpeg is not installed on the server, so only WAV is available.',
      params: [
        { key: 'fileName', label: 'File name', type: 'text' },
        { key: 'scope', label: 'Render', type: 'select', options: [['all', 'Whole file'], ...(hasSel ? [['selection', 'Selection only']] : [])] },
        { key: 'format', label: 'Format', type: 'select', options: formats },
        { key: 'bits', label: 'Bit depth', type: 'select', options: [[16, '16-bit'], [24, '24-bit'], [32, '32-bit float']], show: (p) => p.format === 'wav' },
        { key: 'bits', label: 'Bit depth', type: 'select', options: [[16, '16-bit'], [24, '24-bit']], show: (p) => p.format === 'flac' },
        { key: 'dither', type: 'check', label: 'Dither (TPDF) when reducing bit depth', show: (p) => p.format === 'wav' && p.bits !== 32 },
        { key: 'level', label: 'Compression', type: 'range', min: 0, max: 8, step: 1, show: (p) => p.format === 'flac' },
        { key: 'mp3Mode', label: 'Mode', type: 'select', options: [['cbr', 'Constant bitrate'], ['vbr', 'Variable bitrate']], show: (p) => p.format === 'mp3' },
        { key: 'bitrate', label: 'Bitrate', type: 'select', options: [[64, '64 kbps'], [96, '96 kbps'], [128, '128 kbps'], [160, '160 kbps'], [192, '192 kbps'], [256, '256 kbps'], [320, '320 kbps']], show: (p) => (p.format === 'mp3' && p.mp3Mode === 'cbr') || p.format === 'm4a' || p.format === 'opus' },
        { key: 'vbr', label: 'VBR quality', type: 'select', options: [[0, 'V0 (~245 kbps)'], [2, 'V2 (~190 kbps)'], [4, 'V4 (~165 kbps)'], [6, 'V6 (~115 kbps)']], show: (p) => p.format === 'mp3' && p.mp3Mode === 'vbr' },
        { key: 'quality', label: 'Quality', type: 'range', min: 0, max: 10, step: 1, show: (p) => p.format === 'ogg' },
        { key: 'rate', label: 'Sample rate', type: 'select', options: [[0, `Keep (${sr()} Hz)`], [22050, '22,050 Hz'], [32000, '32,000 Hz'], [44100, '44,100 Hz'], [48000, '48,000 Hz'], [96000, '96,000 Hz']] },
        { key: 'channels', label: 'Channels', type: 'select', options: [['keep', 'Keep'], ['mono', 'Mono (mix down)'], ['stereo', 'Stereo']] },
        { type: 'section', label: 'Metadata', show: (p) => p.format !== 'wav' },
        { key: 'title', label: 'Title', type: 'text', show: (p) => p.format !== 'wav' },
        { key: 'artist', label: 'Artist', type: 'text', show: (p) => p.format !== 'wav' },
        { key: 'album', label: 'Album', type: 'text', show: (p) => p.format !== 'wav' },
        { type: 'section', label: 'Destination' },
        { key: 'dest', label: 'Send to', type: 'select', options: [['download', 'Download to this computer'], ['library', 'Save a copy in the library']] },
      ],
      onApply: (p) => { const { title, artist, album, comment, fileName, scope, ...keep } = p; store.set('export', keep); return doExport(p); },
    });
  } },
  undo: { enabled: () => state.undo.length > 0, run: undo },
  redo: { enabled: () => state.redo.length > 0, run: redo },

  // transport
  play: { needsDoc: true, run: togglePlay },
  stop: { needsDoc: true, run: () => { const from = player.from; const was = player.playing; player.stop(true); if (was && !view.sel) { view.cursor = from; view.redraw(); updateInfo(); } } },
  toStart: { needsDoc: true, run: () => { player.stop(); view.setCursor(0); view.scrollToSample(0); } },
  toEnd: { needsDoc: true, run: () => { player.stop(); view.setCursor(D.docLength(state.doc)); view.scrollToSample(D.docLength(state.doc)); } },
  loop: { run: () => { state.loop = !state.loop; $('loopBtn').setAttribute('aria-pressed', String(state.loop)); } },

  // edit
  cut: { needsDoc: true, needsSel: true, run: () => { const { a, b } = view.sel; state.clipboard = D.slice(state.doc, a, b); commit(D.remove(state.doc, a, b), 'Cut', { sel: null, markers: shiftMarkers(a, b - a, 0) }); view.setCursor(a); } },
  copy: { needsDoc: true, needsSel: true, run: () => { state.clipboard = D.slice(state.doc, view.sel.a, view.sel.b); toast(`Copied ${t(view.sel.b - view.sel.a)}`); } },
  paste: { needsDoc: true, enabled: () => !!state.clipboard, run: () => {
    const clip = state.clipboard.sampleRate === sr() ? state.clipboard : null;
    if (!clip) return toast(`The clipboard is ${state.clipboard.sampleRate} Hz but this file is ${sr()} Hz. Resampling on paste isn't supported yet.`, true);
    const [a, b] = view.sel ? [view.sel.a, view.sel.b] : [view.cursor, view.cursor];
    const n = D.docLength(clip);
    commit(D.replace(state.doc, a, b, clip), 'Paste', { sel: [a, a + n], markers: shiftMarkers(a, b - a, n) });
  } },
  mixPaste: { needsDoc: true, enabled: () => !!state.clipboard, run: () => {
    if (state.clipboard.sampleRate !== sr()) return toast('The clipboard has a different sample rate from this file.', true);
    openDialog({
      id: 'mix', title: 'Mix clipboard', okLabel: 'Mix',
      note: `Mixes ${t(D.docLength(state.clipboard))} of audio in at ${t(view.sel ? view.sel.a : view.cursor)}.`,
      params: [
        { key: 'srcDb', label: 'Clipboard volume', type: 'range', min: -40, max: 12, step: 0.5, unit: 'dB' },
        { key: 'dstDb', label: 'Existing audio', type: 'range', min: -40, max: 12, step: 0.5, unit: 'dB' },
        { key: 'invert', type: 'check', label: 'Invert the clipboard (for phase cancellation)' },
      ],
      defaults: { srcDb: 0, dstDb: 0, invert: false },
      preview: async (p) => { const at = view.sel ? view.sel.a : view.cursor; const seg = D.slice(state.doc, at, at + D.docLength(state.clipboard)); return D.mixInto(seg, 0, state.clipboard, D.dbToGain(p.srcDb) * (p.invert ? -1 : 1), D.dbToGain(p.dstDb)); },
      onApply: (p) => {
        const at = view.sel ? view.sel.a : view.cursor; const n = D.docLength(state.clipboard);
        const mixed = D.mixInto(D.slice(state.doc, at, Math.min(D.docLength(state.doc), at + n)), 0, state.clipboard, D.dbToGain(p.srcDb) * (p.invert ? -1 : 1), D.dbToGain(p.dstDb));
        commit(D.replace(state.doc, at, Math.min(D.docLength(state.doc), at + n), mixed), 'Mix paste', { sel: [at, at + n] });
      },
    });
  } },
  delete: { needsDoc: true, needsSel: true, run: () => { const { a, b } = view.sel; commit(D.remove(state.doc, a, b), 'Delete', { sel: null, markers: shiftMarkers(a, b - a, 0) }); view.setCursor(a); } },
  trim: { needsDoc: true, needsSel: true, run: () => {
    const { a, b } = view.sel;
    const markers = view.markers.filter((m) => m.at >= a && m.at <= b).map((m) => ({ ...m, at: m.at - a }));
    commit(D.slice(state.doc, a, b), 'Trim/Crop', { sel: null, markers }); view.zoomFit(); view.setCursor(0);
  } },
  silence: quick('Mute', D.silence, true),
  insertSilence: { needsDoc: true, run: () => openDialog({
    id: 'insSil', title: 'Insert silence', okLabel: 'Insert',
    params: [
      { key: 'seconds', label: 'Length', type: 'range', min: 0.01, max: 60, step: 0.01, unit: 's' },
      { key: 'where', label: 'Insert at', type: 'select', options: [['cursor', 'Cursor'], ['start', 'Start of file'], ['end', 'End of file']] },
    ],
    defaults: { seconds: 1, where: 'cursor' },
    onApply: (p) => {
      const at = p.where === 'start' ? 0 : p.where === 'end' ? D.docLength(state.doc) : (view.sel ? view.sel.a : view.cursor);
      const n = Math.round(p.seconds * sr());
      commit(D.insertSilence(state.doc, at, p.seconds), `Insert ${p.seconds}s silence`, { sel: [at, at + n], markers: shiftMarkers(at, 0, n) });
    },
  }) },
  marker: { needsDoc: true, run: () => {
    const at = view.sel ? view.sel.a : (player.playing && !player.previewing ? Math.round(player.position()) : view.cursor);
    view.markers = [...view.markers, { at, label: `${view.markers.length + 1}` }].sort((x, y) => x.at - y.at);
    view.redraw(); toast(`Marker at ${t(at)}. Click its flag to jump there, right-click to rename or delete.`);
  } },

  // process
  normalize: processCommand('normalize', 'Normalize…', [
    { key: 'mode', label: 'Normalize using', type: 'select', options: [['peak', 'Peak level'], ['rms', 'Average RMS power (loudness)']] },
    { key: 'levelDb', label: 'Normalize to', type: 'range', min: -40, max: 0, step: 0.1, unit: 'dB' },
    { key: 'ignoreBelowDb', label: 'Ignore below', type: 'range', min: -90, max: -10, step: 1, unit: 'dB', show: (p) => p.mode === 'rms' },
    { key: 'clipping', label: 'If clipping occurs', type: 'select', options: [['lower', 'Lower the level to avoid it'], ['limit', 'Apply a limiter'], ['ignore', 'Ignore (allow clipping)']], show: (p) => p.mode === 'rms' },
    { key: 'independent', type: 'check', label: 'Normalize each channel independently' },
  ], { mode: 'peak', levelDb: -0.1, ignoreBelowDb: -45, clipping: 'lower', independent: false }, (doc, s, e, p) => {
    const r = D.normalize(doc, s, e, p);
    return { doc: r.doc, message: `Gain applied: ${r.gainsDb.map((g) => `${g >= 0 ? '+' : ''}${g.toFixed(2)} dB`).join(' / ')}` };
  }, { presets: { 'Maximize peak (-0.1 dB)': { mode: 'peak', levelDb: -0.1 }, 'Peak -1 dB (streaming headroom)': { mode: 'peak', levelDb: -1 }, 'Speech RMS -18 dB': { mode: 'rms', levelDb: -18, clipping: 'limit' }, 'Music RMS -14 dB': { mode: 'rms', levelDb: -14, clipping: 'limit' } } }),
  volume: processCommand('volume', 'Volume…', [{ key: 'gainDb', label: 'Gain', type: 'range', min: -60, max: 24, step: 0.1, unit: 'dB' }], { gainDb: -3 }, (d, s, e, p) => D.volume(d, s, e, p),
    { presets: { 'Half (-6 dB)': { gainDb: -6.02 }, 'Double (+6 dB)': { gainDb: 6.02 }, '-3 dB': { gainDb: -3 }, '+3 dB': { gainDb: 3 } }, label: (p) => `Volume ${p.gainDb >= 0 ? '+' : ''}${p.gainDb} dB` }),
  fadeIn: quick('Fade in', (d, s, e) => D.fade(d, s, e, { direction: 'in', curve: 'linear' })),
  fadeOut: quick('Fade out', (d, s, e) => D.fade(d, s, e, { direction: 'out', curve: 'linear' })),
  fade: processCommand('fade', 'Fade curve…', [
    { key: 'direction', label: 'Direction', type: 'select', options: [['in', 'Fade in'], ['out', 'Fade out']] },
    { key: 'curve', label: 'Curve', type: 'select', options: [['linear', 'Linear'], ['fast', 'Fast (logarithmic)'], ['slow', 'Slow (exponential)'], ['smooth', 'Smooth (S-curve)'], ['equalPower', 'Equal power (for crossfades)']] },
    { key: 'floorDb', label: 'Fade from/to', type: 'range', min: -60, max: 0, step: 1, unit: 'dB' },
    { key: 'toSilence', type: 'check', label: 'Fade all the way to silence (ignore the level above)' },
  ], { direction: 'in', curve: 'smooth', floorDb: -24, toSilence: true }, (d, s, e, p) => D.fade(d, s, e, { ...p, floorDb: p.toSilence ? -Infinity : p.floorDb }),
    { label: (p) => `Fade ${p.direction} (${p.curve})` }),
  dcOffset: processCommand('dc', 'DC offset…', [
    { key: 'auto', type: 'check', label: 'Detect the offset automatically (per channel)' },
    { key: 'percent', label: 'Remove offset of', type: 'range', min: -10, max: 10, step: 0.001, unit: '%', show: (p) => !p.auto },
  ], { auto: true, percent: 0 }, (d, s, e, p) => { const r = D.dcOffset(d, s, e, p); return { doc: r.doc, message: `Removed offset: ${r.offsets.map((o) => `${(o * 100).toFixed(4)}%`).join(' / ')}` }; }, { label: () => 'Remove DC offset' }),
  autoTrim: processCommand('autoTrim', 'Auto trim…', [
    { key: 'thresholdDb', label: 'Silence threshold', type: 'range', min: -90, max: -10, step: 1, unit: 'dB' },
    { key: 'padMs', label: 'Keep padding', type: 'range', min: 0, max: 2000, step: 5, unit: 'ms' },
    { key: 'fadeMs', label: 'Fade new edges', type: 'range', min: 0, max: 500, step: 1, unit: 'ms' },
    { key: 'start', type: 'check', label: 'Trim the start' },
    { key: 'end', type: 'check', label: 'Trim the end' },
  ], { thresholdDb: -50, padMs: 50, fadeMs: 10, start: true, end: true }, (d, s, e, p) => { const r = D.autoTrim(d, s, e, p); return { doc: r.doc, message: r.removed ? `Removed ${t(r.removed)} of quiet audio` : 'Nothing below the threshold to trim' }; },
    { note: 'Removes quiet audio from the edges of the selection or file.' }),
  reverse: quick('Reverse', D.reverse),
  invert: quick('Invert polarity', D.invert),
  channels: { needsDoc: true, run: () => {
    const nch = state.doc.channels.length;
    openDialog({
      id: 'channels', title: 'Channels', okLabel: 'Convert',
      note: nch === 1 ? 'This file is mono.' : 'This file is stereo. Channel changes always apply to the whole file.',
      params: [
        { key: 'mode', label: 'Convert to', type: 'select', options: nch === 1 ? [['stereo', 'Stereo (copy to both sides)']] : [['mono', 'Mono (mix down)'], ['left', 'Mono (left channel only)'], ['right', 'Mono (right channel only)'], ['swap', 'Swap left and right']] },
        { key: 'mixLeft', label: 'Mix: left share', type: 'range', min: 0, max: 100, step: 1, unit: '%', show: (p) => p.mode === 'mono' },
      ],
      defaults: { mode: nch === 1 ? 'stereo' : 'mono', mixLeft: 50 },
      onApply: (p) => { if (nch === 1) p.mode = 'stereo'; else if (p.mode === 'stereo') p.mode = 'mono'; commit(D.convertChannels(state.doc, p), `Channels: ${p.mode}`); view.setDoc(state.doc, { keepView: true }); },
    });
  } },
  panWidth: { needsDoc: true, enabled: () => state.doc?.channels.length >= 2, run: () => COMMANDS._panWidth.run() },
  _panWidth: processCommand('pan', 'Pan/width…', [
    { key: 'pan', label: 'Pan', type: 'range', min: -100, max: 100, step: 1, unit: 'L/R' },
    { key: 'width', label: 'Stereo width', type: 'range', min: 0, max: 200, step: 1, unit: '%' },
  ], { pan: 0, width: 100 }, (d, s, e, p) => D.panWidth(d, s, e, p), { presets: { 'Mono-ize': { width: 0 }, 'Wider': { width: 140 }, 'Hard left': { pan: -100 }, 'Hard right': { pan: 100 } }, note: '0% width collapses to mono, 200% exaggerates the side signal.' }),
  pitch: processCommand('pitch', 'Pitch/speed…', [
    { key: 'semitones', label: 'Shift', type: 'range', min: -24, max: 24, step: 0.01, unit: 'semitones' },
  ], { semitones: 2 }, (d, s, e, p) => D.applyEffect(d, s, e, 'pitch', p), { note: 'Varispeed: pitch and length change together, like tape.', presets: { 'Octave up': { semitones: 12 }, 'Octave down': { semitones: -12 }, 'PAL speed-up (25/23.976)': { semitones: 0.7067 }, 'PAL slow-down': { semitones: -0.7067 } } }),

  // effects
  graphicEq: processCommand('geq', 'Graphic EQ…', [
    { key: 'bands', type: 'eq', bands: D.GRAPHIC_EQ_BANDS },
    { key: 'outputDb', label: 'Output gain', type: 'range', min: -24, max: 12, step: 0.5, unit: 'dB' },
  ], { bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], outputDb: 0 }, (d, s, e, p) => D.applyEffect(d, s, e, 'graphicEq', p, { spillTail: false }), { presets: {
    'Flat': { bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    'Bass boost': { bands: [6, 5, 3, 1, 0, 0, 0, 0, 0, 0] },
    'Bass cut (rumble)': { bands: [-12, -8, -3, 0, 0, 0, 0, 0, 0, 0] },
    'Treble boost': { bands: [0, 0, 0, 0, 0, 0, 1, 3, 5, 6] },
    'Voice presence': { bands: [-6, -3, 0, 0, 0, 1, 3, 3, 1, 0] },
    'Telephone': { bands: [-15, -15, -10, 0, 3, 3, 0, -10, -15, -15] },
    'Smile curve': { bands: [4, 3, 1, 0, -2, -2, 0, 1, 3, 4], outputDb: -3 },
  } }),
  filter: processCommand('filter', 'Filter…', [
    { key: 'type', label: 'Type', type: 'select', options: [['highpass', 'High-pass (low cut)'], ['lowpass', 'Low-pass (high cut)'], ['bandpass', 'Band-pass'], ['notch', 'Notch'], ['peaking', 'Peak/dip (parametric)'], ['lowshelf', 'Low shelf'], ['highshelf', 'High shelf']] },
    { key: 'frequency', label: 'Frequency', type: 'range', min: 20, max: 20000, step: 1, unit: 'Hz' },
    { key: 'q', label: 'Width (Q)', type: 'range', min: 0.1, max: 30, step: 0.01, show: (p) => !['lowshelf', 'highshelf'].includes(p.type) },
    { key: 'gainDb', label: 'Gain', type: 'range', min: -24, max: 24, step: 0.5, unit: 'dB', show: (p) => ['peaking', 'lowshelf', 'highshelf'].includes(p.type) },
    { key: 'steep', type: 'check', label: 'Steeper slope (two stages)' },
  ], { type: 'highpass', frequency: 80, q: 0.707, gainDb: 0, steep: false }, (d, s, e, p) => D.applyEffect(d, s, e, 'filter', p, { spillTail: false }), { presets: {
    'Rumble cut (80 Hz HPF)': { type: 'highpass', frequency: 80, q: 0.707, steep: true },
    'Hiss cut (10 kHz LPF)': { type: 'lowpass', frequency: 10000, q: 0.707 },
    '50 Hz hum notch': { type: 'notch', frequency: 50, q: 10 },
    '60 Hz hum notch': { type: 'notch', frequency: 60, q: 10 },
    'De-mud (-4 dB @ 300 Hz)': { type: 'peaking', frequency: 300, q: 1.2, gainDb: -4 },
    'Air (+3 dB shelf @ 10k)': { type: 'highshelf', frequency: 10000, gainDb: 3 },
  } }),
  compressor: processCommand('comp', 'Compressor…', [
    { key: 'thresholdDb', label: 'Threshold', type: 'range', min: -60, max: 0, step: 0.5, unit: 'dB' },
    { key: 'ratio', label: 'Ratio', type: 'range', min: 1, max: 20, step: 0.1, unit: ':1' },
    { key: 'kneeDb', label: 'Knee', type: 'range', min: 0, max: 40, step: 1, unit: 'dB' },
    { key: 'attackMs', label: 'Attack', type: 'range', min: 0, max: 1000, step: 0.5, unit: 'ms' },
    { key: 'releaseMs', label: 'Release', type: 'range', min: 1, max: 1000, step: 1, unit: 'ms' },
    { key: 'makeupDb', label: 'Output gain', type: 'range', min: -12, max: 24, step: 0.5, unit: 'dB' },
  ], { thresholdDb: -20, ratio: 4, kneeDb: 6, attackMs: 5, releaseMs: 150, makeupDb: 4 }, (d, s, e, p) => D.applyEffect(d, s, e, 'compressor', p, { spillTail: false }), { presets: {
    'Gentle (2:1)': { thresholdDb: -18, ratio: 2, kneeDb: 10, attackMs: 20, releaseMs: 250, makeupDb: 2 },
    'Vocal leveler': { thresholdDb: -24, ratio: 3, kneeDb: 8, attackMs: 5, releaseMs: 120, makeupDb: 5 },
    'Drum punch': { thresholdDb: -16, ratio: 4, kneeDb: 2, attackMs: 25, releaseMs: 80, makeupDb: 3 },
    'Limiter (brickwall-ish)': { thresholdDb: -6, ratio: 20, kneeDb: 0, attackMs: 0.5, releaseMs: 50, makeupDb: 5.5 },
    'Broadcast': { thresholdDb: -28, ratio: 6, kneeDb: 6, attackMs: 3, releaseMs: 200, makeupDb: 10 },
  } }),
  gate: processCommand('gate', 'Noise gate…', [
    { key: 'thresholdDb', label: 'Threshold', type: 'range', min: -90, max: -10, step: 0.5, unit: 'dB' },
    { key: 'attackMs', label: 'Attack', type: 'range', min: 0.1, max: 100, step: 0.1, unit: 'ms' },
    { key: 'holdMs', label: 'Hold', type: 'range', min: 0, max: 1000, step: 1, unit: 'ms' },
    { key: 'releaseMs', label: 'Release', type: 'range', min: 1, max: 2000, step: 1, unit: 'ms' },
    { key: 'floorDb', label: 'Reduce by', type: 'range', min: -90, max: 0, step: 1, unit: 'dB' },
    { key: 'linked', type: 'check', label: 'Link channels' },
  ], { thresholdDb: -45, attackMs: 2, holdMs: 60, releaseMs: 150, floorDb: -80, linked: true }, (d, s, e, p) => D.noiseGate(d, s, e, p), { presets: {
    'Voice (tight)': { thresholdDb: -40, attackMs: 1, holdMs: 80, releaseMs: 120, floorDb: -60 },
    'Voice (natural)': { thresholdDb: -48, attackMs: 3, holdMs: 150, releaseMs: 300, floorDb: -18 },
    'Drums': { thresholdDb: -30, attackMs: 0.2, holdMs: 30, releaseMs: 60, floorDb: -90 },
  } }),
  delay: processCommand('delay', 'Delay/echo…', [
    { key: 'delayMs', label: 'Delay time', type: 'range', min: 1, max: 5000, step: 1, unit: 'ms' },
    { key: 'feedback', label: 'Feedback', type: 'range', min: 0, max: 95, step: 1, unit: '%' },
    { key: 'toneHz', label: 'Echo tone (low-pass)', type: 'range', min: 500, max: 20000, step: 10, unit: 'Hz' },
    { key: 'dryDb', label: 'Dry out', type: 'range', min: -60, max: 6, step: 0.5, unit: 'dB' },
    { key: 'wetDb', label: 'Wet out', type: 'range', min: -60, max: 6, step: 0.5, unit: 'dB' },
  ], { delayMs: 350, feedback: 35, toneHz: 6000, dryDb: 0, wetDb: -8 }, (d, s, e, p) => D.applyEffect(d, s, e, 'delay', p, { spillTail: p.spillTail }), { tail: true, presets: {
    'Slapback': { delayMs: 110, feedback: 0, toneHz: 8000, wetDb: -6 },
    'Quarter note @120': { delayMs: 500, feedback: 40, toneHz: 5000, wetDb: -9 },
    'Canyon': { delayMs: 900, feedback: 55, toneHz: 3000, wetDb: -6 },
    'Doubler': { delayMs: 25, feedback: 0, toneHz: 12000, wetDb: -3 },
  } }),
  chorus: processCommand('chorus', 'Chorus/flange…', [
    { key: 'delayMs', label: 'Base delay', type: 'range', min: 0.5, max: 50, step: 0.1, unit: 'ms' },
    { key: 'depthMs', label: 'Depth', type: 'range', min: 0, max: 20, step: 0.1, unit: 'ms' },
    { key: 'rateHz', label: 'Rate', type: 'range', min: 0.01, max: 10, step: 0.01, unit: 'Hz' },
    { key: 'feedback', label: 'Feedback', type: 'range', min: -95, max: 95, step: 1, unit: '%' },
    { key: 'dryDb', label: 'Dry out', type: 'range', min: -60, max: 6, step: 0.5, unit: 'dB' },
    { key: 'wetDb', label: 'Wet out', type: 'range', min: -60, max: 6, step: 0.5, unit: 'dB' },
  ], { delayMs: 18, depthMs: 4, rateHz: 0.8, feedback: 0, dryDb: -3, wetDb: -6 }, (d, s, e, p) => D.applyEffect(d, s, e, 'chorus', p, { spillTail: p.spillTail }), { tail: true, presets: {
    'Chorus': { delayMs: 18, depthMs: 4, rateHz: 0.8, feedback: 0, wetDb: -3 },
    'Flanger': { delayMs: 2, depthMs: 1.8, rateHz: 0.25, feedback: 70, wetDb: 0 },
    'Jet flange': { delayMs: 1, depthMs: 1, rateHz: 0.1, feedback: 85, wetDb: 0 },
    'Vibrato': { delayMs: 5, depthMs: 2, rateHz: 5, feedback: 0, dryDb: -60, wetDb: 0 },
  } }),
  reverb: processCommand('reverb', 'Reverb…', [
    { key: 'decaySec', label: 'Decay time', type: 'range', min: 0.1, max: 10, step: 0.05, unit: 's' },
    { key: 'preDelayMs', label: 'Pre-delay', type: 'range', min: 0, max: 300, step: 1, unit: 'ms' },
    { key: 'roomSize', label: 'Room size', type: 'range', min: 0, max: 100, step: 1, unit: '%' },
    { key: 'damping', label: 'High damping', type: 'range', min: 0, max: 100, step: 1, unit: '%' },
    { key: 'dryDb', label: 'Dry out', type: 'range', min: -60, max: 6, step: 0.5, unit: 'dB' },
    { key: 'wetDb', label: 'Reverb out', type: 'range', min: -60, max: 6, step: 0.5, unit: 'dB' },
  ], { decaySec: 1.8, preDelayMs: 20, roomSize: 50, damping: 50, dryDb: 0, wetDb: -12 }, (d, s, e, p) => D.applyEffect(d, s, e, 'reverb', p, { spillTail: p.spillTail }), { tail: true, presets: {
    'Small room': { decaySec: 0.6, preDelayMs: 5, roomSize: 25, damping: 60, wetDb: -14 },
    'Vocal plate': { decaySec: 1.6, preDelayMs: 30, roomSize: 45, damping: 35, wetDb: -12 },
    'Concert hall': { decaySec: 3.2, preDelayMs: 40, roomSize: 85, damping: 45, wetDb: -10 },
    'Cathedral': { decaySec: 7, preDelayMs: 70, roomSize: 100, damping: 55, wetDb: -8 },
    'Reverb only (100% wet)': { dryDb: -60, wetDb: 0 },
  } }),
  distortion: processCommand('dist', 'Distortion…', [
    { key: 'drive', label: 'Drive', type: 'range', min: 0, max: 100, step: 1, unit: '%' },
    { key: 'mix', label: 'Mix', type: 'range', min: 0, max: 100, step: 1, unit: '%' },
    { key: 'outputDb', label: 'Output', type: 'range', min: -30, max: 6, step: 0.5, unit: 'dB' },
  ], { drive: 30, mix: 100, outputDb: -6 }, (d, s, e, p) => D.distortion(d, s, e, p), { presets: { 'Warm saturation': { drive: 8, mix: 100, outputDb: -1 }, 'Overdrive': { drive: 35, mix: 100, outputDb: -6 }, 'Fuzz': { drive: 100, mix: 100, outputDb: -10 } } }),

  // view
  zoomIn: { needsDoc: true, run: () => view.zoomBy(0.5) },
  zoomOut: { needsDoc: true, run: () => view.zoomBy(2) },
  zoomFit: { needsDoc: true, run: () => view.zoomFit() },
  zoomSel: { needsDoc: true, needsSel: true, run: () => view.zoomToRange(view.sel.a, view.sel.b) },
  stats: { needsDoc: true, run: () => {
    const [a, b, hasSel] = range();
    const st = D.statistics(state.doc, a, b);
    const names = st.length === 1 ? ['Mono'] : st.length === 2 ? ['Left', 'Right'] : st.map((_, i) => `Ch ${i + 1}`);
    const go = (s) => { $('dlg').close(); view.setCursor(s); view.scrollToSample(s, true); };
    const rows = [
      ['Peak level', (x) => fmtDb(x.peakDb)],
      ['Peak position', (x) => ({ text: t(x.peakAt), go: x.peakAt })],
      ['Minimum sample', (x) => ({ text: `${x.minSample.toFixed(5)}`, go: x.minAt })],
      ['Maximum sample', (x) => ({ text: `${x.maxSample.toFixed(5)}`, go: x.maxAt })],
      ['RMS power', (x) => fmtDb(x.rmsDb)],
      ['Crest factor', (x) => `${x.crestDb.toFixed(2)} dB`],
      ['DC offset', (x) => `${x.dcPercent.toFixed(4)} %`],
      ['Zero crossings', (x) => `${x.zeroCrossingsHz.toFixed(1)} Hz`],
      ['Clipped samples', (x) => String(x.clipped)],
    ];
    openDialog({
      title: `Statistics — ${hasSel ? 'selection' : 'whole file'} (${t(b - a)})`,
      custom: (body) => {
        const table = el('table', { className: 'stats' });
        table.append(el('tr', {}, el('th', { textContent: '' }), ...names.map((n) => el('th', { textContent: n }))));
        for (const [label, f] of rows) {
          table.append(el('tr', {}, el('td', { textContent: label }), ...st.map((x) => {
            const v = f(x);
            return typeof v === 'object' ? el('td', { className: 'link', textContent: v.text, title: 'Go there', onclick: () => go(v.go) }) : el('td', { textContent: v });
          })));
        }
        body.append(table);
      },
      note: 'Click a position to move the cursor there.',
    });
  } },
  help: { run: () => openDialog({
    title: 'Keyboard shortcuts',
    custom: (body) => {
      const keys = [['Space', 'Play / stop'], ['L', 'Loop the selection'], ['Home / End', 'Go to start / end'], ['Click, drag', 'Place cursor, select'], ['Shift+click', 'Extend selection'], ['Double-click', 'Select between markers (or all)'], ['Ctrl+A', 'Select all'], ['Esc', 'Clear selection'], ['Ctrl+X / C / V', 'Cut / copy / paste'], ['Ctrl+M', 'Mix paste'], ['Delete', 'Delete selection'], ['Ctrl+T', 'Trim/crop to selection'], ['Ctrl+Z / Ctrl+Shift+Z', 'Undo / redo'], ['M', 'Drop a marker'], ['↑ / ↓ or Ctrl+wheel', 'Zoom in / out'], ['Alt+wheel', 'Vertical zoom'], ['F', 'Zoom to fit'], ['← / →', 'Nudge cursor (Shift: by 1 s)'], ['Ctrl+O / S / E', 'Open / save / export']];
      body.append(el('div', { className: 'keys' }, ...keys.flatMap(([k, d]) => [el('kbd', { textContent: k }), el('span', { textContent: d })])));
    },
  }) },
};

// ---------------- wiring ----------------
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-cmd]');
  if (!b || b.disabled) return;
  const c = COMMANDS[b.dataset.cmd];
  if (c) { e.preventDefault(); c.run(); updateInfo(); }
});

// Enter in a dialog field should apply, not hit the first button (Cancel).
$('dlgForm').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.matches('input:not([type="checkbox"]), select')) { e.preventDefault(); if (!$('dlgOk').hidden) $('dlgOk').click(); }
});

$('fileInput').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) openLocalFile(f); });
$('libSearch').addEventListener('input', renderLibrary);

const editor = $('editor');
['dragenter', 'dragover'].forEach((ev) => document.addEventListener(ev, (e) => { if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); editor.classList.add('dragover'); } }));
['dragleave', 'drop'].forEach((ev) => document.addEventListener(ev, (e) => { if (ev === 'dragleave' && e.relatedTarget) return; editor.classList.remove('dragover'); }));
document.addEventListener('drop', (e) => { const f = e.dataTransfer?.files?.[0]; if (f) { e.preventDefault(); openLocalFile(f); } });

const run = (name) => { const c = COMMANDS[name]; if (!c) return; if ((c.needsDoc && !state.doc) || (c.needsSel && !view.sel) || (c.enabled && !c.enabled())) return; c.run(); updateInfo(); };
document.addEventListener('keydown', (e) => {
  if ($('dlg').open || e.target.closest('input, select, textarea')) return;
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  const map = mod
    ? { z: e.shiftKey ? 'redo' : 'undo', y: 'redo', x: 'cut', c: 'copy', v: 'paste', m: 'mixPaste', t: 'trim', s: 'save', e: 'export', o: 'open' }
    : { ' ': 'play', l: 'loop', m: 'marker', home: 'toStart', end: 'toEnd', delete: 'delete', backspace: 'delete', f: 'zoomFit', arrowup: 'zoomIn', arrowdown: 'zoomOut', '?': 'help' };
  if (mod && k === 'a') { e.preventDefault(); if (state.doc) view.setSelection(0, D.docLength(state.doc)); return; }
  if (!mod && k === 'escape') { if (!$('library').hidden) closeLibrary(); else if (state.doc) view.setCursor(view.cursor); return; }
  if (!mod && (k === 'arrowleft' || k === 'arrowright') && state.doc) {
    e.preventDefault();
    const step = e.shiftKey ? sr() : Math.max(1, Math.round(view.spp * 10));
    view.setCursor(view.cursor + (k === 'arrowleft' ? -step : step)); view.scrollToSample(view.cursor); return;
  }
  if (map[k]) { e.preventDefault(); run(map[k]); }
});
window.addEventListener('beforeunload', (e) => { if (state.dirty && state.doc) { e.preventDefault(); e.returnValue = ''; } });

async function init() {
  try {
    state.server = await (await api('/api/health')).json();
    $('stServer').textContent = `Soundbench ${state.server.version}${state.server.ffmpeg ? '' : ' · FFmpeg missing'}`;
  } catch { $('stServer').textContent = 'Server unreachable'; }
  updateInfo(); drawMeter(null);
}
init();

// Exposed for debugging in the console.
window.soundbench = { state, view, COMMANDS, openLibraryItem, D };
