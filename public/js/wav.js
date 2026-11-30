// WAV encoding (16/24-bit PCM with optional TPDF dither, or 32-bit float) and header sniffing.

export function encodeWav(doc, { bits = 16, dither = true } = {}) {
  const nch = doc.channels.length;
  const n = doc.channels[0].length;
  const float = bits === 32;
  const bps = bits / 8;
  const dataSize = n * nch * bps;
  const buf = new ArrayBuffer(44 + dataSize);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + dataSize, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, float ? 3 : 1, true); v.setUint16(22, nch, true);
  v.setUint32(24, doc.sampleRate, true); v.setUint32(28, doc.sampleRate * nch * bps, true);
  v.setUint16(32, nch * bps, true); v.setUint16(34, bits, true);
  str(36, 'data'); v.setUint32(40, dataSize, true);

  let o = 44;
  const max = bits === 24 ? 8388607 : 32767;
  const lsb = 1 / max;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < nch; c++) {
      let x = doc.channels[c][i];
      if (float) { v.setFloat32(o, x, true); o += 4; continue; }
      if (dither) x += (Math.random() - Math.random()) * lsb; // TPDF, ±1 LSB
      const s = Math.max(-max - 1, Math.min(max, Math.round(x * max)));
      if (bits === 16) { v.setInt16(o, s, true); o += 2; }
      else { v.setUint8(o, s & 0xff); v.setUint8(o + 1, (s >> 8) & 0xff); v.setUint8(o + 2, (s >> 16) & 0xff); o += 3; }
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}

// Returns the native sample rate from a WAV, FLAC, or MP3/AIFF header when it can be read cheaply.
export function sniffSampleRate(ab) {
  const v = new DataView(ab);
  const tag = (o, n) => String.fromCharCode(...new Uint8Array(ab, o, Math.min(n, ab.byteLength - o)));
  try {
    if (tag(0, 4) === 'RIFF' && tag(8, 4) === 'WAVE') {
      for (let o = 12; o + 8 <= ab.byteLength;) {
        const id = tag(o, 4), size = v.getUint32(o + 4, true);
        if (id === 'fmt ') return v.getUint32(o + 12, true);
        o += 8 + size + (size & 1);
      }
    }
    if (tag(0, 4) === 'fLaC') return (v.getUint32(18) >>> 12) & 0xfffff;
    let o = 0;
    if (tag(0, 3) === 'ID3') o = 10 + ((v.getUint8(6) << 21) | (v.getUint8(7) << 14) | (v.getUint8(8) << 7) | v.getUint8(9));
    for (const end = Math.min(ab.byteLength - 4, o + 65536); o < end; o++) {
      if (v.getUint8(o) === 0xff && (v.getUint8(o + 1) & 0xe0) === 0xe0) {
        const ver = (v.getUint8(o + 1) >> 3) & 3, idx = (v.getUint8(o + 2) >> 2) & 3;
        if (idx === 3 || ver === 1) continue;
        const base = [44100, 48000, 32000][idx];
        return ver === 3 ? base : ver === 2 ? base / 2 : base / 4;
      }
    }
  } catch { /* fall through */ }
  return null;
}
