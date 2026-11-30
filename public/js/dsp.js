// Audio documents and processing. A document is { sampleRate, channels: Float32Array[] }.
// Every operation is non-destructive: it returns a new document, so undo is just keeping the old one.

export const dbToGain = (db) => Math.pow(10, db / 20);
export const gainToDb = (g) => (g > 0 ? 20 * Math.log10(g) : -Infinity);

export const docLength = (doc) => (doc.channels[0] ? doc.channels[0].length : 0);
export const makeDoc = (sampleRate, channels) => ({ sampleRate, channels });
export const emptyDoc = (sampleRate, nch, length) => makeDoc(sampleRate, Array.from({ length: nch }, () => new Float32Array(length)));

export function fromAudioBuffer(buf) {
  return makeDoc(buf.sampleRate, Array.from({ length: buf.numberOfChannels }, (_, c) => new Float32Array(buf.getChannelData(c))));
}

export function toAudioBuffer(doc, ctx, s = 0, e = docLength(doc)) {
  const len = Math.max(1, e - s);
  const buf = (ctx || globalThis).createBuffer ? ctx.createBuffer(doc.channels.length, len, doc.sampleRate)
    : new AudioBuffer({ numberOfChannels: doc.channels.length, length: len, sampleRate: doc.sampleRate });
  doc.channels.forEach((ch, c) => buf.copyToChannel(ch.subarray(s, s + len), c));
  return buf;
}

// ---------- editing ----------
export function slice(doc, s, e) {
  return makeDoc(doc.sampleRate, doc.channels.map((ch) => ch.slice(s, e)));
}

export function remove(doc, s, e) {
  return makeDoc(doc.sampleRate, doc.channels.map((ch) => {
    const out = new Float32Array(ch.length - (e - s));
    out.set(ch.subarray(0, s));
    out.set(ch.subarray(e), s);
    return out;
  }));
}

// Maps a clip's channels onto the target channel count (mono → both sides, stereo → mono mix).
function matchChannels(clip, nch) {
  if (clip.channels.length === nch) return clip.channels;
  if (clip.channels.length === 1) return Array.from({ length: nch }, () => clip.channels[0]);
  if (nch === 1) {
    const out = new Float32Array(clip.channels[0].length);
    for (const ch of clip.channels) for (let i = 0; i < out.length; i++) out[i] += ch[i] / clip.channels.length;
    return [out];
  }
  return Array.from({ length: nch }, (_, c) => clip.channels[Math.min(c, clip.channels.length - 1)]);
}

// Replaces [s, e) with clip (clip may have a different length). Insert = replace(doc, at, at, clip).
export function replace(doc, s, e, clip) {
  const src = matchChannels(clip, doc.channels.length);
  const clipLen = src[0].length;
  return makeDoc(doc.sampleRate, doc.channels.map((ch, c) => {
    const out = new Float32Array(ch.length - (e - s) + clipLen);
    out.set(ch.subarray(0, s));
    out.set(src[c], s);
    out.set(ch.subarray(e), s + clipLen);
    return out;
  }));
}

// Mixes clip into the document starting at `at` (extends the document if needed).
export function mixInto(doc, at, clip, clipGain = 1, docGain = 1) {
  const src = matchChannels(clip, doc.channels.length);
  const len = Math.max(docLength(doc), at + src[0].length);
  return makeDoc(doc.sampleRate, doc.channels.map((ch, c) => {
    const out = new Float32Array(len);
    out.set(ch);
    const x = src[c];
    if (docGain !== 1) for (let i = 0; i < x.length; i++) out[at + i] *= docGain;
    for (let i = 0; i < x.length; i++) out[at + i] += x[i] * clipGain;
    return out;
  }));
}

// Applies fn(channelData, channelIndex) to [s, e) on a copy of the document.
export function mapRange(doc, s, e, fn) {
  return makeDoc(doc.sampleRate, doc.channels.map((ch, c) => {
    const out = new Float32Array(ch);
    fn(out.subarray(s, e), c);
    return out;
  }));
}

// ---------- processing ----------
export const silence = (doc, s, e) => mapRange(doc, s, e, (x) => x.fill(0));
export const reverse = (doc, s, e) => mapRange(doc, s, e, (x) => x.reverse());
export const invert = (doc, s, e) => mapRange(doc, s, e, (x) => { for (let i = 0; i < x.length; i++) x[i] = -x[i]; });

export function insertSilence(doc, at, seconds) {
  const n = Math.round(seconds * doc.sampleRate);
  return replace(doc, at, at, emptyDoc(doc.sampleRate, doc.channels.length, n));
}

export function volume(doc, s, e, { gainDb = 0 }) {
  const g = dbToGain(gainDb);
  return mapRange(doc, s, e, (x) => { for (let i = 0; i < x.length; i++) x[i] *= g; });
}

// Fade curves, all mapping t in [0,1] to gain in [0,1].
export const FADE_CURVES = {
  linear: (t) => t,
  fast: (t) => 1 - Math.pow(1 - t, 3), // logarithmic-ish: rises quickly
  slow: (t) => t * t * t,              // exponential-ish: rises slowly
  smooth: (t) => 0.5 - 0.5 * Math.cos(Math.PI * t),
  equalPower: (t) => Math.sin((Math.PI / 2) * t),
};

export function fade(doc, s, e, { direction = 'in', curve = 'linear', floorDb = -Infinity }) {
  const f = FADE_CURVES[curve] || FADE_CURVES.linear;
  const floor = Number.isFinite(floorDb) ? dbToGain(floorDb) : 0;
  return mapRange(doc, s, e, (x) => {
    const n = x.length;
    for (let i = 0; i < n; i++) {
      const t = n > 1 ? i / (n - 1) : 1;
      const g = f(direction === 'in' ? t : 1 - t);
      x[i] *= floor + (1 - floor) * g;
    }
  });
}

function rms(x) { let sum = 0; for (let i = 0; i < x.length; i++) sum += x[i] * x[i]; return Math.sqrt(sum / Math.max(1, x.length)); }
function peak(x) { let p = 0; for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > p) p = a; } return p; }

// RMS over only the parts louder than `ignoreBelowDb` (measured in 50 ms blocks), so silence doesn't skew it.
function gatedRms(x, sampleRate, ignoreBelowDb) {
  if (!Number.isFinite(ignoreBelowDb)) return rms(x);
  const block = Math.max(1, Math.round(sampleRate * 0.05));
  const th = dbToGain(ignoreBelowDb);
  let sum = 0, n = 0;
  for (let i = 0; i < x.length; i += block) {
    const b = x.subarray(i, i + block);
    const r = rms(b);
    if (r >= th) { for (let j = 0; j < b.length; j++) sum += b[j] * b[j]; n += b.length; }
  }
  return n ? Math.sqrt(sum / n) : rms(x);
}

// Soft-knee limiter used when RMS normalization would clip.
function limit(x, ceiling) {
  const knee = ceiling * 0.8;
  for (let i = 0; i < x.length; i++) {
    const a = Math.abs(x[i]);
    if (a > knee) {
      const over = (a - knee) / (ceiling - knee);
      const y = knee + (ceiling - knee) * Math.tanh(over);
      x[i] = Math.sign(x[i]) * y;
    }
  }
}

// Normalize to a peak level or an average RMS level.
// clipping: 'lower' (reduce gain so peaks fit), 'limit' (apply a limiter), 'ignore'.
export function normalize(doc, s, e, { mode = 'peak', levelDb = -0.1, independent = false, ignoreBelowDb = -45, clipping = 'lower', ceilingDb = -0.1 }) {
  const segs = doc.channels.map((ch) => ch.subarray(s, e));
  const measure = (x) => (mode === 'rms' ? gatedRms(x, doc.sampleRate, ignoreBelowDb) : peak(x));
  const target = dbToGain(levelDb);
  const ceiling = dbToGain(ceilingDb);
  const gains = independent
    ? segs.map((x) => { const m = measure(x); return m > 0 ? target / m : 1; })
    : (() => { const m = Math.max(...segs.map(measure)); const g = m > 0 ? target / m : 1; return segs.map(() => g); })();

  if (mode === 'rms' && clipping === 'lower') {
    const peaks = segs.map(peak);
    for (let c = 0; c < gains.length; c++) {
      const p = independent ? peaks[c] : Math.max(...peaks);
      if (p * gains[c] > ceiling) gains[c] = ceiling / p;
    }
  }
  return {
    doc: mapRange(doc, s, e, (x, c) => {
      const g = gains[c];
      for (let i = 0; i < x.length; i++) x[i] *= g;
      if (mode === 'rms' && clipping === 'limit') limit(x, ceiling);
    }),
    gainsDb: gains.map(gainToDb),
  };
}

// Removes DC offset: measured automatically per channel, or a fixed value (in % of full scale).
export function dcOffset(doc, s, e, { auto = true, percent = 0 }) {
  const offsets = doc.channels.map((ch) => {
    if (!auto) return percent / 100;
    const x = ch.subarray(s, e); let sum = 0;
    for (let i = 0; i < x.length; i++) sum += x[i];
    return sum / Math.max(1, x.length);
  });
  return { doc: mapRange(doc, s, e, (x, c) => { const o = offsets[c]; for (let i = 0; i < x.length; i++) x[i] -= o; }), offsets };
}

// Finds where the audio rises above the threshold at the start / end. Returns sample bounds.
export function findAudioBounds(doc, s, e, thresholdDb) {
  const th = dbToGain(thresholdDb);
  let first = e, last = s;
  for (const ch of doc.channels) {
    for (let i = s; i < e; i++) if (Math.abs(ch[i]) >= th) { if (i < first) first = i; break; }
    for (let i = e - 1; i >= s; i--) if (Math.abs(ch[i]) >= th) { if (i > last) last = i; break; }
  }
  return first > last ? null : { first, last: last + 1 };
}

// Auto trim/crop: cut quiet audio from the start and/or end, keep a little padding and fade the new edges.
export function autoTrim(doc, s, e, { thresholdDb = -50, padMs = 20, fadeMs = 10, start = true, end = true }) {
  const b = findAudioBounds(doc, s, e, thresholdDb);
  if (!b) return { doc, removed: 0 };
  const pad = Math.round((padMs / 1000) * doc.sampleRate);
  const a = start ? Math.max(s, b.first - pad) : s;
  const z = end ? Math.min(e, b.last + pad) : e;
  let out = replace(doc, s, e, slice(doc, a, z));
  const fadeN = Math.min(Math.round((fadeMs / 1000) * doc.sampleRate), Math.floor((z - a) / 2));
  if (fadeN > 1) {
    if (start && a > s) out = fade(out, s, s + fadeN, { direction: 'in', curve: 'smooth' });
    if (end && z < e) out = fade(out, s + (z - a) - fadeN, s + (z - a), { direction: 'out', curve: 'smooth' });
  }
  return { doc: out, removed: (e - s) - (z - a), cutStart: a - s };
}

// Channel conversion. mode: mono (mix), left, right, stereo (duplicate mono), swap.
export function convertChannels(doc, { mode = 'mono', mixLeft = 50 }) {
  const [L, R = L] = doc.channels;
  const n = L.length;
  if (mode === 'stereo') return makeDoc(doc.sampleRate, doc.channels.length === 1 ? [new Float32Array(L), new Float32Array(L)] : doc.channels.map((c) => new Float32Array(c)));
  if (mode === 'swap') return makeDoc(doc.sampleRate, [new Float32Array(R), new Float32Array(L), ...doc.channels.slice(2).map((c) => new Float32Array(c))]);
  if (mode === 'left') return makeDoc(doc.sampleRate, [new Float32Array(L)]);
  if (mode === 'right') return makeDoc(doc.sampleRate, [new Float32Array(R)]);
  const wl = mixLeft / 100, wr = 1 - wl;
  const out = new Float32Array(n);
  if (doc.channels.length <= 2) for (let i = 0; i < n; i++) out[i] = L[i] * wl + R[i] * wr;
  else for (const ch of doc.channels) for (let i = 0; i < n; i++) out[i] += ch[i] / doc.channels.length;
  return makeDoc(doc.sampleRate, [out]);
}

// Pan (constant power, -100 left .. +100 right) and stereo width (0 = mono, 100 = unchanged, 200 = wide).
export function panWidth(doc, s, e, { pan = 0, width = 100 }) {
  if (doc.channels.length < 2) return doc;
  const th = ((pan + 100) / 200) * (Math.PI / 2);
  const gl = Math.cos(th) * Math.SQRT2, gr = Math.sin(th) * Math.SQRT2;
  const w = width / 100;
  const L = doc.channels[0].slice(), R = doc.channels[1].slice();
  for (let i = s; i < e; i++) {
    const m = (L[i] + R[i]) / 2, d = ((L[i] - R[i]) / 2) * w;
    L[i] = (m + d) * gl; R[i] = (m - d) * gr;
  }
  return makeDoc(doc.sampleRate, [L, R, ...doc.channels.slice(2)]);
}

// Noise gate with attack / hold / release (ms) and a floor (how far the gate turns down).
export function noiseGate(doc, s, e, { thresholdDb = -45, attackMs = 2, holdMs = 50, releaseMs = 120, floorDb = -80, linked = true }) {
  const sr = doc.sampleRate;
  const th = dbToGain(thresholdDb), floor = dbToGain(floorDb);
  const aCoef = 1 / Math.max(1, (attackMs / 1000) * sr), rCoef = 1 / Math.max(1, (releaseMs / 1000) * sr);
  const hold = Math.round((holdMs / 1000) * sr);
  const env = Math.exp(-1 / Math.max(1, 0.002 * sr));
  const run = (inputs, outputs) => {
    let level = 0, g = floor, held = 0;
    for (let i = 0; i < inputs[0].length; i++) {
      let a = 0;
      for (const x of inputs) a = Math.max(a, Math.abs(x[i]));
      level = Math.max(a, level * env);
      if (level >= th) { held = hold; g = Math.min(1, g + aCoef); }
      else if (held > 0) held--;
      else g = Math.max(floor, g - rCoef);
      for (const x of outputs) x[i] *= g;
    }
  };
  const out = makeDoc(sr, doc.channels.map((c) => new Float32Array(c)));
  const segs = out.channels.map((c) => c.subarray(s, e));
  if (linked) run(segs, segs); else segs.forEach((x) => run([x], [x]));
  return out;
}

export function distortion(doc, s, e, { drive = 30, outputDb = -6, mix = 100 }) {
  const k = (drive / 100) * 50 + 1;
  const norm = Math.tanh(k);
  const og = dbToGain(outputDb), wet = mix / 100;
  return mapRange(doc, s, e, (x) => {
    for (let i = 0; i < x.length; i++) x[i] = (x[i] * (1 - wet) + (Math.tanh(k * x[i]) / norm) * wet) * og;
  });
}

// ---------- statistics ----------
export function statistics(doc, s, e) {
  const sr = doc.sampleRate;
  return doc.channels.map((ch) => {
    const x = ch.subarray(s, e);
    let min = Infinity, max = -Infinity, minAt = 0, maxAt = 0, sum = 0, sq = 0, zc = 0, clipped = 0;
    for (let i = 0; i < x.length; i++) {
      const v = x[i];
      if (v < min) { min = v; minAt = i; }
      if (v > max) { max = v; maxAt = i; }
      sum += v; sq += v * v;
      if (i && (v >= 0) !== (x[i - 1] >= 0)) zc++;
      if (Math.abs(v) >= 0.999) clipped++;
    }
    const n = Math.max(1, x.length);
    const pk = Math.max(Math.abs(min), Math.abs(max));
    const r = Math.sqrt(sq / n);
    return {
      peakDb: gainToDb(pk), peakAt: (Math.abs(min) > Math.abs(max) ? minAt : maxAt) + s,
      minSample: min, minAt: minAt + s, maxSample: max, maxAt: maxAt + s,
      rmsDb: gainToDb(r), dcPercent: (sum / n) * 100,
      crestDb: r > 0 ? gainToDb(pk / r) : 0,
      zeroCrossingsHz: (zc / n) * sr / 2, clipped, samples: x.length,
    };
  });
}

// ---------- Web Audio rendered effects ----------
// Renders [s, e) through a node graph built by build(ctx, input) => outputNode. tail: extra seconds to capture.
export async function renderGraph(doc, s, e, build, tailSec = 0) {
  const len = e - s + Math.round(tailSec * doc.sampleRate);
  const ctx = new OfflineAudioContext(doc.channels.length, Math.max(1, len), doc.sampleRate);
  const src = ctx.createBufferSource();
  src.buffer = toAudioBuffer(doc, ctx, s, e);
  const out = build(ctx, src);
  out.connect(ctx.destination);
  src.start();
  const rendered = await ctx.startRendering();
  return fromAudioBuffer(rendered);
}

// Applies a rendered result back over [s, e). If the render is longer (tail), the extra is mixed after e.
export function applyRendered(doc, s, e, rendered, { spillTail = true } = {}) {
  const body = slice(rendered, 0, e - s);
  let out = replace(doc, s, e, body);
  const tailLen = docLength(rendered) - (e - s);
  if (spillTail && tailLen > 0) out = mixInto(out, e, slice(rendered, e - s, docLength(rendered)));
  return out;
}

const dryWet = (ctx, input, wetNode, dryDb, wetDb) => {
  const sum = ctx.createGain();
  const dry = ctx.createGain(); dry.gain.value = Number.isFinite(dryDb) ? dbToGain(dryDb) : 0;
  const wet = ctx.createGain(); wet.gain.value = Number.isFinite(wetDb) ? dbToGain(wetDb) : 0;
  input.connect(dry).connect(sum);
  wetNode.connect(wet).connect(sum);
  return sum;
};

export const GRAPHIC_EQ_BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

export const EFFECTS = {
  graphicEq: {
    tail: () => 0.05,
    build: (p) => (ctx, src) => {
      let node = src;
      GRAPHIC_EQ_BANDS.forEach((f, i) => {
        const b = ctx.createBiquadFilter();
        b.type = i === 0 ? 'lowshelf' : i === GRAPHIC_EQ_BANDS.length - 1 ? 'highshelf' : 'peaking';
        b.frequency.value = f; b.Q.value = 1.41; b.gain.value = p.bands[i] || 0;
        node = node.connect(b);
      });
      const g = ctx.createGain(); g.gain.value = dbToGain(p.outputDb || 0);
      return node.connect(g);
    },
  },
  filter: {
    tail: () => 0.05,
    build: (p) => (ctx, src) => {
      let node = src;
      for (let i = 0; i < (p.steep ? 2 : 1); i++) {
        const b = ctx.createBiquadFilter();
        b.type = p.type; b.frequency.value = p.frequency; b.Q.value = p.q; b.gain.value = p.gainDb;
        node = node.connect(b);
      }
      return node;
    },
  },
  compressor: {
    tail: () => 0,
    build: (p) => (ctx, src) => {
      const c = ctx.createDynamicsCompressor();
      c.threshold.value = p.thresholdDb; c.ratio.value = p.ratio; c.knee.value = p.kneeDb;
      c.attack.value = p.attackMs / 1000; c.release.value = p.releaseMs / 1000;
      const g = ctx.createGain(); g.gain.value = dbToGain(p.makeupDb);
      return src.connect(c).connect(g);
    },
  },
  delay: {
    tail: (p) => Math.min(30, (p.delayMs / 1000) * Math.ceil(Math.log(0.001) / Math.log(Math.max(0.01, p.feedback / 100)) || 1)),
    build: (p) => (ctx, src) => {
      const d = ctx.createDelay(10); d.delayTime.value = p.delayMs / 1000;
      const fb = ctx.createGain(); fb.gain.value = Math.min(0.95, p.feedback / 100);
      const tone = ctx.createBiquadFilter(); tone.type = 'lowpass'; tone.frequency.value = p.toneHz;
      src.connect(d); d.connect(tone); tone.connect(fb); fb.connect(d);
      return dryWet(ctx, src, tone, p.dryDb, p.wetDb);
    },
  },
  chorus: {
    tail: (p) => 0.1 + (p.feedback > 0 ? 0.5 : 0),
    build: (p) => (ctx, src) => {
      const d = ctx.createDelay(1); d.delayTime.value = p.delayMs / 1000;
      const lfo = ctx.createOscillator(); lfo.frequency.value = p.rateHz;
      const depth = ctx.createGain(); depth.gain.value = p.depthMs / 1000;
      lfo.connect(depth).connect(d.delayTime); lfo.start();
      const fb = ctx.createGain(); fb.gain.value = Math.max(-0.95, Math.min(0.95, p.feedback / 100));
      src.connect(d); d.connect(fb); fb.connect(d);
      return dryWet(ctx, src, d, p.dryDb, p.wetDb);
    },
  },
  reverb: {
    tail: (p) => p.decaySec + p.preDelayMs / 1000,
    build: (p) => (ctx, src) => {
      const conv = ctx.createConvolver();
      conv.buffer = impulseResponse(ctx, p);
      const pre = ctx.createDelay(1); pre.delayTime.value = p.preDelayMs / 1000;
      src.connect(pre).connect(conv);
      return dryWet(ctx, src, conv, p.dryDb, p.wetDb);
    },
  },
  pitch: {
    // Varispeed: changes pitch and length together, like playing tape faster or slower.
    tail: () => 0,
    length: (p, len) => Math.round(len / Math.pow(2, p.semitones / 12)),
    build: (p) => (ctx, src) => { src.playbackRate.value = Math.pow(2, p.semitones / 12); return src; },
  },
};

// Synthetic room: decaying stereo noise with early reflections and high-frequency damping.
function impulseResponse(ctx, { decaySec = 2, damping = 50, roomSize = 50 }) {
  const sr = ctx.sampleRate;
  const len = Math.max(1, Math.round(decaySec * sr));
  const ir = ctx.createBuffer(2, len, sr);
  const damp = 1 - damping / 120;
  for (let c = 0; c < 2; c++) {
    const x = ir.getChannelData(c);
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const t = i / len;
      const n = Math.random() * 2 - 1;
      lp = lp + (n - lp) * (damp * (1 - t) + 0.05);
      x[i] = lp * Math.pow(1 - t, 2 + (100 - roomSize) / 25);
    }
    for (let k = 1; k <= 6; k++) {
      const at = Math.round(((roomSize / 100) * 0.03 + 0.003) * k * sr * (1 + 0.13 * c));
      if (at < len) x[at] += 0.5 / k;
    }
  }
  return ir;
}

export async function applyEffect(doc, s, e, name, params, { spillTail = true } = {}) {
  const fx = EFFECTS[name];
  if (name === 'pitch') {
    const outLen = fx.length(params, e - s);
    const ctx = new OfflineAudioContext(doc.channels.length, Math.max(1, outLen), doc.sampleRate);
    const src = ctx.createBufferSource(); src.buffer = toAudioBuffer(doc, ctx, s, e);
    fx.build(params)(ctx, src).connect(ctx.destination); src.start();
    return replace(doc, s, e, fromAudioBuffer(await ctx.startRendering()));
  }
  const rendered = await renderGraph(doc, s, e, fx.build(params), fx.tail(params));
  return applyRendered(doc, s, e, rendered, { spillTail });
}

// Resample a whole document (used by export).
export async function resample(doc, rate) {
  if (rate === doc.sampleRate) return doc;
  const len = Math.max(1, Math.round((docLength(doc) * rate) / doc.sampleRate));
  const ctx = new OfflineAudioContext(doc.channels.length, len, rate);
  const src = ctx.createBufferSource(); src.buffer = toAudioBuffer(doc, ctx);
  src.connect(ctx.destination); src.start();
  return fromAudioBuffer(await ctx.startRendering());
}
