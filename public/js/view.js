// Waveform view: main canvas, time ruler and an overview strip, with zoom, scroll, selection and markers.
import { docLength } from './dsp.js';

export function formatTime(sec, sr, mode = 'time') {
  if (!Number.isFinite(sec)) return '--';
  if (mode === 'samples') return String(Math.round(sec * sr));
  const neg = sec < 0; sec = Math.abs(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const ss = s.toFixed(3).padStart(6, '0');
  return (neg ? '-' : '') + (h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`);
}

const BASE_BLOCK = 64;

// Min/max pyramid so drawing stays fast at any zoom level.
function buildPeaks(doc) {
  return doc.channels.map((ch) => {
    const levels = [];
    let block = BASE_BLOCK;
    let n = Math.ceil(ch.length / block);
    let min = new Float32Array(n), max = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let lo = 1, hi = -1;
      for (let j = i * block, e = Math.min(ch.length, j + block); j < e; j++) { const v = ch[j]; if (v < lo) lo = v; if (v > hi) hi = v; }
      min[i] = lo; max[i] = hi;
    }
    levels.push({ block, min, max });
    while (n > 1) {
      const m = Math.ceil(n / 4); const nmin = new Float32Array(m), nmax = new Float32Array(m);
      for (let i = 0; i < m; i++) {
        let lo = 1, hi = -1;
        for (let j = i * 4, e = Math.min(n, j + 4); j < e; j++) { if (min[j] < lo) lo = min[j]; if (max[j] > hi) hi = max[j]; }
        nmin[i] = lo; nmax[i] = hi;
      }
      block *= 4; n = m; min = nmin; max = nmax;
      levels.push({ block, min, max });
    }
    return levels;
  });
}

function minMax(ch, levels, a, b) {
  let lo = 1, hi = -1;
  if (b - a <= BASE_BLOCK * 2) {
    for (let i = Math.max(0, a); i < Math.min(ch.length, b); i++) { const v = ch[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
  } else {
    let L = levels[0];
    for (const lv of levels) { if (lv.block * 2 <= b - a) L = lv; else break; }
    const i0 = Math.max(0, Math.floor(a / L.block)), i1 = Math.min(L.min.length, Math.ceil(b / L.block));
    for (let i = i0; i < i1; i++) { if (L.min[i] < lo) lo = L.min[i]; if (L.max[i] > hi) hi = L.max[i]; }
  }
  return lo > hi ? [0, 0] : [lo, hi];
}

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export class WaveView {
  constructor({ main, ruler, overview, onChange, onMarkerClick, onMarkerMenu }) {
    Object.assign(this, { main, ruler, overview, onChange, onMarkerClick, onMarkerMenu });
    this.doc = null; this.peaks = null;
    this.start = 0; this.spp = 512; this.vzoom = 1;
    this.sel = null; this.cursor = 0; this.playhead = null; this.markers = [];
    this.followPlayhead = true;
    this._raf = 0;
    new ResizeObserver(() => { if (this.doc) this.clampView(); this.redraw(); }).observe(main);
    new ResizeObserver(() => this.redraw()).observe(overview);
    this._bind();
  }

  get length() { return this.doc ? docLength(this.doc) : 0; }
  get width() { return this.main.clientWidth; }
  get sr() { return this.doc ? this.doc.sampleRate : 44100; }

  setDoc(doc, { keepView = false } = {}) {
    const prevLen = this.length;
    this.doc = doc;
    this.peaks = doc ? buildPeaks(doc) : null;
    if (!keepView || !prevLen) this.zoomFit();
    else this.clampView();
    if (this.sel) { this.sel = { a: Math.min(this.sel.a, this.length), b: Math.min(this.sel.b, this.length) }; if (this.sel.a === this.sel.b) this.sel = null; }
    this.cursor = Math.min(this.cursor, this.length);
    this.redraw();
  }

  maxSpp() { return Math.max(1 / 64, this.length / Math.max(1, this.width)); }
  clampView() {
    this.spp = Math.min(Math.max(this.spp, 1 / 64), Math.max(this.maxSpp(), 1 / 64));
    const visible = this.width * this.spp;
    this.start = Math.max(0, Math.min(this.start, Math.max(0, this.length - visible)));
  }
  zoomFit() { this.spp = this.maxSpp(); this.start = 0; this.clampView(); this.redraw(); this.onChange?.(); }
  zoomBy(factor, anchorX = this.width / 2) {
    const anchor = this.start + anchorX * this.spp;
    this.spp *= factor; this.clampView();
    this.start = anchor - anchorX * this.spp; this.clampView(); this.redraw(); this.onChange?.();
  }
  zoomToRange(a, b) {
    if (b <= a) return;
    this.spp = (b - a) / (this.width * 0.96); this.clampView();
    this.start = a - (this.width * 0.02) * this.spp; this.clampView(); this.redraw(); this.onChange?.();
  }
  scrollToSample(x, center = false) {
    const visible = this.width * this.spp;
    if (center) this.start = x - visible / 2;
    else if (x < this.start) this.start = x;
    else if (x > this.start + visible) this.start = x - visible * 0.1;
    this.clampView(); this.redraw();
  }
  xToSample(x) { return Math.max(0, Math.min(this.length, Math.round(this.start + x * this.spp))); }
  sampleToX(s) { return (s - this.start) / this.spp; }

  setSelection(a, b) {
    if (a == null) { this.sel = null; this.redraw(); this.onChange?.(); return; }
    const lo = Math.max(0, Math.min(a, b)), hi = Math.min(this.length, Math.max(a, b));
    this.sel = hi > lo ? { a: lo, b: hi } : null;
    this.cursor = lo;
    this.redraw(); this.onChange?.();
  }
  setCursor(s) { this.cursor = Math.max(0, Math.min(this.length, s)); this.sel = null; this.redraw(); this.onChange?.(); }
  setPlayhead(s) {
    this.playhead = s;
    if (s != null && this.followPlayhead) {
      const visible = this.width * this.spp;
      if (s > this.start + visible * 0.95 || s < this.start) { this.start = s - visible * 0.05; this.clampView(); }
    }
    this.redraw();
  }

  redraw() { if (!this._raf) this._raf = requestAnimationFrame(() => { this._raf = 0; this._draw(); }); }

  _fit(canvas) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
    const g = canvas.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { g, w, h };
  }

  _draw() {
    const C = { bg: css('--wave-bg'), wave: css('--wave'), waveSel: css('--wave-sel'), sel: css('--sel'), grid: css('--grid'), axis: css('--axis'), cursor: css('--cursor'), play: css('--playhead'), marker: css('--marker'), text: css('--text-dim'), rulerBg: css('--ruler-bg'), lane: css('--lane') };
    this._drawMain(C); this._drawRuler(C); this._drawOverview(C);
  }

  _drawMain(C) {
    const { g, w, h } = this._fit(this.main);
    g.fillStyle = C.bg; g.fillRect(0, 0, w, h);
    if (!this.doc) return;
    const nch = this.doc.channels.length;
    const laneH = h / nch;
    if (this.sel) {
      const x0 = this.sampleToX(this.sel.a), x1 = this.sampleToX(this.sel.b);
      g.fillStyle = C.sel; g.fillRect(Math.max(0, x0), 0, Math.min(w, x1) - Math.max(0, x0), h);
    }
    for (let c = 0; c < nch; c++) {
      const top = c * laneH, mid = top + laneH / 2, amp = (laneH / 2 - 4) * this.vzoom;
      if (c) { g.fillStyle = C.lane; g.fillRect(0, top, w, 1); }
      g.fillStyle = C.grid;
      for (const lv of [0.5, -0.5]) g.fillRect(0, Math.round(mid - lv * amp), w, 1);
      g.fillStyle = C.axis; g.fillRect(0, Math.round(mid), w, 1);
      const ch = this.doc.channels[c], levels = this.peaks[c];
      g.save(); g.beginPath(); g.rect(0, top, w, laneH); g.clip();
      if (this.spp < 1) {
        // Zoomed in past one sample per pixel: draw the actual samples.
        const s0 = Math.floor(this.start), s1 = Math.min(ch.length, Math.ceil(this.start + w * this.spp) + 1);
        g.strokeStyle = C.wave; g.lineWidth = 1.25; g.beginPath();
        for (let i = s0; i < s1; i++) { const x = this.sampleToX(i), y = mid - ch[i] * amp; i === s0 ? g.moveTo(x, y) : g.lineTo(x, y); }
        g.stroke();
        if (this.spp < 1 / 6) { g.fillStyle = C.wave; for (let i = s0; i < s1; i++) { g.beginPath(); g.arc(this.sampleToX(i), mid - ch[i] * amp, 2, 0, 7); g.fill(); } }
      } else {
        for (let x = 0; x < w; x++) {
          const a = Math.floor(this.start + x * this.spp), b = Math.floor(this.start + (x + 1) * this.spp);
          if (a >= ch.length) break;
          const [lo, hi] = minMax(ch, levels, a, Math.max(a + 1, b));
          const inSel = this.sel && a >= this.sel.a && a < this.sel.b;
          g.fillStyle = inSel ? C.waveSel : C.wave;
          const y0 = mid - hi * amp, y1 = mid - lo * amp;
          g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
        }
      }
      g.restore();
    }
    g.fillStyle = C.marker;
    for (const m of this.markers) { const x = Math.round(this.sampleToX(m.at)); if (x >= 0 && x <= w) for (let y = 0; y < h; y += 6) g.fillRect(x, y, 1, 3); }
    const cx = Math.round(this.sampleToX(this.cursor));
    if (cx >= 0 && cx <= w) { g.fillStyle = C.cursor; g.fillRect(cx, 0, 1, h); }
    if (this.playhead != null) { const px = Math.round(this.sampleToX(this.playhead)); if (px >= 0 && px <= w) { g.fillStyle = C.play; g.fillRect(px - 0.5, 0, 2, h); } }
  }

  _drawRuler(C) {
    const { g, w, h } = this._fit(this.ruler);
    g.fillStyle = C.rulerBg; g.fillRect(0, 0, w, h);
    if (!this.doc) return;
    const sr = this.sr, secPerPx = this.spp / sr;
    const steps = [0.0001, 0.0002, 0.0005, 0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
    const step = steps.find((s) => s / secPerPx >= 90) || 3600;
    const t0 = this.start / sr, t1 = t0 + w * secPerPx;
    g.fillStyle = C.text; g.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace'; g.textBaseline = 'top';
    const dec = step < 0.001 ? 4 : step < 0.01 ? 3 : step < 0.1 ? 2 : step < 1 ? 1 : 0;
    for (let t = Math.floor(t0 / step) * step; t <= t1; t += step) {
      const x = Math.round((t * sr - this.start) / this.spp);
      g.fillRect(x, h - 10, 1, 10);
      const m = Math.floor(t / 60), s = t - m * 60;
      g.fillText(m ? `${m}:${s.toFixed(dec).padStart(dec ? dec + 3 : 2, '0')}` : `${s.toFixed(dec)}s`, x + 3, 3);
      for (let k = 1; k < 5; k++) { const xx = Math.round(x + (k * step) / 5 / secPerPx); g.fillRect(xx, h - 4, 1, 4); }
    }
    g.fillStyle = C.marker;
    this._markerHits = [];
    this.markers.forEach((m, i) => {
      const x = Math.round(this.sampleToX(m.at));
      if (x < -60 || x > w) return;
      const label = m.label || String(i + 1);
      const tw = Math.min(110, g.measureText(label).width + 8);
      g.fillRect(x, 0, 1, h);
      g.fillRect(x, h - 13, tw, 13);
      g.fillStyle = C.bg; g.fillText(label, x + 4, h - 12, tw - 6); g.fillStyle = C.marker;
      this._markerHits.push({ x0: x - 2, x1: x + tw, i });
    });
    const cx = Math.round(this.sampleToX(this.cursor));
    g.fillStyle = C.cursor; g.beginPath(); g.moveTo(cx - 5, 0); g.lineTo(cx + 5, 0); g.lineTo(cx, 7); g.fill();
  }

  _drawOverview(C) {
    const { g, w, h } = this._fit(this.overview);
    g.fillStyle = C.rulerBg; g.fillRect(0, 0, w, h);
    if (!this.doc || !this.length) return;
    const spp = this.length / w, mid = h / 2;
    g.fillStyle = C.wave;
    for (let x = 0; x < w; x++) {
      let lo = 0, hi = 0;
      this.doc.channels.forEach((ch, c) => { const [a, b] = minMax(ch, this.peaks[c], Math.floor(x * spp), Math.floor((x + 1) * spp) + 1); lo = Math.min(lo, a); hi = Math.max(hi, b); });
      g.fillRect(x, mid - hi * (mid - 2), 1, Math.max(1, (hi - lo) * (mid - 2)));
    }
    if (this.sel) { g.fillStyle = C.sel; g.fillRect(this.sel.a / spp, 0, Math.max(1, (this.sel.b - this.sel.a) / spp), h); }
    const vx = this.start / spp, vw = Math.max(3, (this.width * this.spp) / spp);
    g.strokeStyle = C.cursor; g.lineWidth = 1; g.strokeRect(vx + 0.5, 0.5, Math.min(w - vx, vw) - 1, h - 1);
    if (this.playhead != null) { g.fillStyle = C.play; g.fillRect(this.playhead / spp, 0, 1, h); }
  }

  _bind() {
    const main = this.main;
    let drag = null;
    const xOf = (e, el) => e.clientX - el.getBoundingClientRect().left;
    let autoScroll = 0;
    const tickScroll = () => {
      if (!drag || !autoScroll) return;
      this.start += autoScroll * this.spp * 12; this.clampView();
      const s = this.xToSample(autoScroll < 0 ? 0 : this.width);
      this.sel = { a: Math.min(drag.anchor, s), b: Math.max(drag.anchor, s) };
      this.redraw(); this.onChange?.();
      requestAnimationFrame(tickScroll);
    };

    main.addEventListener('pointerdown', (e) => {
      if (!this.doc || e.button !== 0) return;
      main.setPointerCapture(e.pointerId);
      const s = this.xToSample(xOf(e, main));
      const anchor = e.shiftKey ? (this.sel ? (Math.abs(s - this.sel.a) < Math.abs(s - this.sel.b) ? this.sel.b : this.sel.a) : this.cursor) : s;
      drag = { anchor, moved: e.shiftKey };
      if (e.shiftKey) this.setSelection(anchor, s); else this.setCursor(s);
    });
    main.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const x = xOf(e, main);
      const s = this.xToSample(x);
      if (Math.abs(s - drag.anchor) / this.spp > 2) drag.moved = true;
      if (drag.moved) {
        this.sel = s === drag.anchor ? null : { a: Math.min(drag.anchor, s), b: Math.max(drag.anchor, s) };
        this.cursor = this.sel ? this.sel.a : s;
        this.redraw(); this.onChange?.();
      }
      const was = autoScroll;
      autoScroll = x < 0 ? -1 : x > this.width ? 1 : 0;
      if (autoScroll && !was) requestAnimationFrame(tickScroll);
    });
    const end = () => { drag = null; autoScroll = 0; };
    main.addEventListener('pointerup', end); main.addEventListener('pointercancel', end);

    main.addEventListener('dblclick', (e) => {
      if (!this.doc) return;
      const s = this.xToSample(xOf(e, main));
      const pts = [0, ...this.markers.map((m) => m.at).sort((a, b) => a - b), this.length];
      let a = 0, b = this.length;
      for (let i = 0; i < pts.length - 1; i++) if (s >= pts[i] && s <= pts[i + 1]) { a = pts[i]; b = pts[i + 1]; break; }
      this.setSelection(a, b);
    });

    const wheel = (e) => {
      if (!this.doc) return;
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) this.zoomBy(Math.exp(e.deltaY * 0.01), xOf(e, main));
      else if (e.altKey) { this.vzoom = Math.max(0.25, Math.min(32, this.vzoom * Math.exp(-e.deltaY * 0.005))); this.redraw(); this.onChange?.(); }
      else { const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY; this.start += d * this.spp; this.clampView(); this.redraw(); this.onChange?.(); }
    };
    main.addEventListener('wheel', wheel, { passive: false });
    this.ruler.addEventListener('wheel', wheel, { passive: false });

    this.ruler.addEventListener('pointerdown', (e) => {
      if (!this.doc) return;
      const x = xOf(e, this.ruler);
      const hit = (this._markerHits || []).find((m) => x >= m.x0 && x <= m.x1 && e.offsetY > this.ruler.clientHeight - 14);
      if (hit) return this.onMarkerClick?.(hit.i, e);
      this.setCursor(this.xToSample(x));
    });
    this.ruler.addEventListener('contextmenu', (e) => {
      const x = xOf(e, this.ruler);
      const hit = (this._markerHits || []).find((m) => x >= m.x0 && x <= m.x1);
      if (hit) { e.preventDefault(); this.onMarkerMenu?.(hit.i, e); }
    });

    let ovDrag = false;
    const ovMove = (e) => {
      if (!this.doc) return;
      const spp = this.length / this.overview.clientWidth;
      this.start = xOf(e, this.overview) * spp - (this.width * this.spp) / 2; this.clampView(); this.redraw(); this.onChange?.();
    };
    this.overview.addEventListener('pointerdown', (e) => { ovDrag = true; this.overview.setPointerCapture(e.pointerId); ovMove(e); });
    this.overview.addEventListener('pointermove', (e) => ovDrag && ovMove(e));
    this.overview.addEventListener('pointerup', () => { ovDrag = false; });
  }
}
