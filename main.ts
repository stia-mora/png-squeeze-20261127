// PNG squeeze: a lossless PNG re-encoder written from scratch for png-squeeze-01.
// Strategy: decode the stored RGBA input, reduce the colour type (palette / grey /
// grey+alpha / RGB / RGBA, with a tRNS key when the image has a single transparent
// value), pick a per-row filter per row by a cheap heuristic screened with zlib,
// then compress with a hand-written DEFLATE encoder (lazy LZ77 matching, dynamic
// Huffman per block, fixed Huffman when it wins), falling back to zlib level 9
// whenever the hand-written stream is not smaller. Deterministic: no clock, no
// randomness, fixed work budgets; the same input always yields the same bytes.
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync } from 'node:zlib';

// ---------------------------------------------------------------- CRC / Adler
const CRC_TAB = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TAB[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(buf) {
  let a = 1, b = 0;
  for (let i = 0; i < buf.length;) {
    const end = Math.min(buf.length, i + 5552);
    for (; i < end; i++) { a += buf[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG decode
const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredict(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode any bit-depth-8, non-interlaced PNG of colour type 0/2/3/4/6 to RGBA.
function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIG[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, width = 0, height = 0, ctype = 6, palette = null, trns = null;
  const idat = [];
  let seenIhdr = false, ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`bad CRC in ${type}`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      seenIhdr = true;
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0); height = dv.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported bit depth / interlace');
      ctype = data[9];
      if (!Object.hasOwn(CHANS, ctype)) throw new Error(`unsupported colour type ${ctype}`);
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error(`unexpected chunk ${type}`);
  }
  if (!seenIhdr || !ended || idat.length === 0) throw new Error('incomplete PNG');
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const bpp = CHANS[ctype];
  const stride = width * bpp;
  if (raw.length !== height * (stride + 1)) throw new Error('IDAT length mismatch');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else if (ft === 4) for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0;
      const b = y > 0 ? samples[p + i] : 0;
      const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      samples[o + i] = raw[src + i] + paethPredict(a, b, c);
    } else throw new Error(`bad filter type ${ft}`);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (ctype === 6) rgba.set(samples);
  else if (ctype === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (ctype === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (ctype === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analyse
// One pass: opaque? grey? distinct colours (up to 257)? The single transparent
// value a tRNS key could name, or null.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true, many = false;
  const counts = new Map();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const w = r * 16777216 + g * 65536 + b * 256 + a;
      const k = counts.get(w);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(w, 1);
      } else counts.set(w, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [];
    for (const [w, count] of counts) {
      colours.push({ r: Math.floor(w / 16777216), g: Math.floor(w / 65536) % 256, b: Math.floor(w / 256) % 256, a: w % 256, word: w, count });
    }
  }
  // Transparent key: every non-opaque pixel is alpha 0 with one shared value,
  // and no opaque pixel shares that value.
  let key = -1, keyOk = true;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) { keyOk = false; break; }
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) { keyOk = false; break; }
  }
  let tkey = null;
  if (keyOk && key !== -1) {
    tkey = key;
    for (let d = 0; d < rgba.length; d += 4) {
      if (rgba[d + 3] !== 255) continue;
      const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (v === key) { tkey = null; break; }
    }
  }
  return { opaque, grey, colours, tkey };
}

// ---------------------------------------------------------------- forms
// A form is one way to hold the image exactly: {colourType, bpp, samples, plte, trns}.
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0, tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get(rgba[d] * 16777216 + rgba[d + 1] * 65536 + rgba[d + 2] * 256 + rgba[d + 3]);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function channelForm(rgba, ct, tkey) {
  let trns = null;
  if (tkey !== null) {
    if (ct === 0) trns = Uint8Array.of(0, tkey);
    else if (ct === 2) trns = Uint8Array.of(0, tkey >>> 16, 0, (tkey >>> 8) & 0xff, 0, tkey & 0xff);
  }
  if (ct === 6) return { colourType: 6, bpp: 4, samples: rgba.slice(), plte: null, trns };
  const n = rgba.length >>> 2;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return { colourType: ct, bpp: ch, samples: out, plte: null, trns };
}

// All exact forms worth screening, palette first.
function formsOf(rgba, info) {
  const forms = [];
  if (info.colours !== null) {
    forms.push(paletteForm(rgba, info.colours, 'count'));
    forms.push(paletteForm(rgba, info.colours, 'luminance'));
    if (!info.grey) return forms;
  }
  const ct = info.grey
    ? (info.opaque || info.tkey !== null ? 0 : 4)
    : (info.opaque || info.tkey !== null ? 2 : 6);
  forms.push(channelForm(rgba, ct, info.tkey));
  return forms;
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------------------------------------------------------------- filters
function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  else for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paethPredict(a, b, c);
  }
}

// Sum of |signed byte| of a filtered row (PNG spec section 12.8 heuristic).
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Distinct neighbouring byte pairs in a row (fewer pairs compress better).
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// Filter the whole image by `choice`: a fixed type, 'minsum' or 'pairs'.
function filterImage(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRowInto(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trial[t]);
      const cost = choice === 'minsum' ? signedSum(trial[t]) : pairsOf(trial[t], seen, ++stamp);
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// Brute-force per-row filter choice: each row's five filters are weighed by
// their actual deflate cost (level 4) given the 32 KiB written before the row.
function filterBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trial[t].subarray(1));
      const len = before.length === 0
        ? deflateSync(trial[t], { level: 4, memLevel: 9 }).length
        : deflateSync(trial[t], { level: 4, memLevel: 9, dictionary: before }).length;
      if (len < best) { best = len; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// Screen one filtered candidate with zlib level 6 and return its byte weight.
function weigh(raw, extra) {
  return deflateSync(raw, { level: 6, memLevel: 8 }).length + extra;
}

// Pick the best (form, filter) by screening: each form by minsum, then the
// winning form again by pairs, the fixed filters and brute force. Returns
// {form, raw}.
function pickBest(rgba, width, height, info) {
  const forms = formsOf(rgba, info);
  let best = null;
  for (const form of forms) {
    const raw = filterImage(form.samples, width, height, form.bpp, 'minsum');
    const bytes = weigh(raw, chunkBytes(form));
    if (best === null || bytes < best.bytes) best = { form, raw, bytes, choice: 'minsum' };
  }
  const form = best.form;
  const extra = chunkBytes(form);
  for (const choice of ['pairs', 0, 1, 2, 4]) {
    const raw = filterImage(form.samples, width, height, form.bpp, choice);
    const bytes = weigh(raw, extra);
    if (bytes < best.bytes) best = { form, raw, bytes, choice };
  }
  const rawBrute = filterBrute(form.samples, width, height, form.bpp);
  const bytesBrute = weigh(rawBrute, extra);
  if (bytesBrute < best.bytes) best = { form, raw: rawBrute, bytes: bytesBrute, choice: 'brute' };
  return best;
}

// ---------------------------------------------------------------- DEFLATE
// A hand-written DEFLATE encoder: lazy LZ77 matching over hash chains, then
// per-block Huffman coding (dynamic, or fixed when it wins), blocks split by
// input coverage. No clock, no randomness: fully deterministic.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSymbol(len) {
  for (let i = 28; i >= 0; i--) if (len >= LEN_BASE[i]) return 257 + i;
  return 257;
}
function distSymbol(d) {
  for (let i = 29; i >= 0; i--) if (d >= DIST_BASE[i]) return i;
  return 0;
}

class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(val, n) {
    this.acc |= (val & ((1 << n) - 1)) << this.nbits;
    this.nbits += n;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  finish() { if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; } }
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

// Huffman code lengths from frequencies, capped at maxBits (zlib's overflow
// redistribution), then canonical codes. All-zero frequencies give all-zero.
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lens;
  if (syms.length === 1) { lens[syms[0]] = 1; return lens; }
  const nf = [], left = [], right = [], sym = [];
  for (const s of syms) { nf.push(freq[s]); left.push(-1); right.push(-1); sym.push(s); }
  const active = [];
  for (let i = 0; i < nf.length; i++) active.push(i);
  while (active.length > 1) {
    let m1 = -1, m2 = -1;
    for (const idx of active) {
      if (m1 === -1 || nf[idx] < nf[m1] || (nf[idx] === nf[m1] && idx < m1)) { m2 = m1; m1 = idx; }
      else if (m2 === -1 || nf[idx] < nf[m2] || (nf[idx] === nf[m2] && idx < m2)) { m2 = idx; }
    }
    const ni = nf.length;
    nf.push(nf[m1] + nf[m2]); left.push(m1); right.push(m2); sym.push(-1);
    active.splice(active.indexOf(m1), 1);
    active.splice(active.indexOf(m2), 1);
    active.push(ni);
  }
  const stack = [[active[0], 0]];
  while (stack.length) {
    const [node, d] = stack.pop();
    if (sym[node] >= 0) lens[sym[node]] = d;
    else { stack.push([left[node], d + 1]); stack.push([right[node], d + 1]); }
  }
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lens[i] > maxLen) maxLen = lens[i];
  if (maxLen > maxBits) {
    // Length-limit by clamping, then repairing the Kraft sum in exact integer
    // units (a code of length l contributes 2^(maxBits-l) units of 2^maxBits):
    // lengthening a code removes units, shortening one adds units. Lengthen
    // the longest codes first (fewest units removed per step, least damage),
    // shorten the longest codes first when repairing an overshoot. Returns
    // null when it cannot reach an exact complete code.
    for (let i = 0; i < n; i++) if (lens[i] > maxBits) lens[i] = maxBits;
    const T = 1 << maxBits;
    let U = 0;
    for (let i = 0; i < n; i++) if (lens[i] > 0) U += 1 << (maxBits - lens[i]);
    const live = syms.slice();
    let guard = 0;
    while (U !== T && guard++ < 100000) {
      if (U > T) {
        // Lengthen: the longest lengthen-able code (least damage), but never
        // remove more units than the excess unless no code fits (then repair
        // the overshoot below with an exact shorten).
        const D = U - T;
        let best = -1, bestR = 0;
        for (const s of live) {
          if (lens[s] >= maxBits) continue;
          const r = 1 << (maxBits - lens[s] - 1);
          if (r <= D && (best === -1 || lens[s] > lens[best] || (lens[s] === lens[best] && freq[s] < freq[best]))) { best = s; bestR = r; }
        }
        if (best === -1) {
          for (const s of live) {
            if (lens[s] >= maxBits) continue;
            const r = 1 << (maxBits - lens[s] - 1);
            if (best === -1 || r < bestR || (r === bestR && freq[s] < freq[best])) { best = s; bestR = r; }
          }
        }
        if (best === -1) return null;
        U -= bestR;
        lens[best]++;
      } else {
        // Shorten: the largest addition that fits the deficit (exact repair),
        // most frequent on a tie; otherwise the smallest addition.
        const Dl = T - U;
        let best = -1, bestA = 0;
        for (const s of live) {
          if (lens[s] <= 1) continue;
          const a = 1 << (maxBits - lens[s]);
          if (a <= Dl && (best === -1 || a > bestA || (a === bestA && freq[s] > freq[best]))) { best = s; bestA = a; }
        }
        if (best === -1) {
          for (const s of live) {
            if (lens[s] <= 1) continue;
            const a = 1 << (maxBits - lens[s]);
            if (best === -1 || a < bestA || (a === bestA && freq[s] > freq[best])) { best = s; bestA = a; }
          }
        }
        if (best === -1) return null;
        U += bestA;
        lens[best]--;
      }
    }
    if (U !== T) return null;
  }
  return lens;
}

// True when `lens` is a complete prefix code within maxBits (Kraft sum 1).
function lengthsValid(lens, maxBits) {
  let units = 0, maxLen = 0;
  for (let i = 0; i < lens.length; i++) {
    if (lens[i] === 0) continue;
    if (lens[i] > maxBits) return false;
    if (lens[i] > maxLen) maxLen = lens[i];
    units += 1 << (maxBits - lens[i]);
  }
  return maxLen > 0 && units === (1 << maxBits);
}

function canonicalCodes(lens) {
  let maxLen = 0;
  for (let i = 0; i < lens.length; i++) if (lens[i] > maxLen) maxLen = lens[i];
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < lens.length; i++) if (lens[i] > 0) blCount[lens[i]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Int32Array(lens.length);
  for (let i = 0; i < lens.length; i++) if (lens[i] > 0) codes[i] = nextCode[lens[i]]++;
  return { codes, maxLen };
}

const HASH_BITS = 15, HASH_SIZE = 1 << HASH_BITS, HASH_MASK = HASH_SIZE - 1;
const MAX_CHAIN = 4096, NICE_LEN = 258, GOOD_LEN = 32, WIN = 32768;

// Lazy LZ77 tokenisation. Tokens: sym (literal 0-255 or length symbol 257-285),
// len (match length, 0 for literals), dist, pos (input offset of the token).
function tokenize(data) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const tokSym = new Uint16Array(n + 1);
  const tokLen = new Uint16Array(n + 1);
  const tokDist = new Uint16Array(n + 1);
  const tokPos = new Uint32Array(n + 1);
  let ntok = 0;
  const hashAt = (p) => (Math.imul((data[p] << 16) ^ (data[p + 1] << 8) ^ data[p + 2], 2654435761) >>> 17) & HASH_MASK;
  function insertAt(p) {
    const h = hashAt(p);
    prev[p] = head[h];
    head[h] = p;
  }
  function bestMatch(p, doInsert) {
    if (doInsert) insertAt(p);
    const maxLen = Math.min(258, n - p);
    if (maxLen < 3) return { len: 0, dist: 0 };
    let cand = doInsert ? prev[p] : head[hashAt(p)];
    const limit = p - WIN;
    let best = 0, bestDist = 0, chain = 0, chainMax = MAX_CHAIN;
    while (cand >= limit && cand >= 0 && chain < chainMax) {
      if (data[cand + best] === data[p + best]) {
        let l = 0;
        while (l < maxLen && data[cand + l] === data[p + l]) l++;
        if (l > best) {
          best = l; bestDist = p - cand;
          if (l >= NICE_LEN) break;
          if (l >= GOOD_LEN) chainMax = MAX_CHAIN >> 2;
        }
      }
      cand = prev[cand];
      chain++;
    }
    return { len: best, dist: bestDist };
  }
  let pos = 0, next = null;
  while (pos < n) {
    const m = next !== null ? next : bestMatch(pos, true);
    next = null;
    if (m.len >= 3 && pos + 1 < n) {
      const m2 = bestMatch(pos + 1, false);
      if (m2.len > m.len) {
        tokSym[ntok] = data[pos]; tokLen[ntok] = 0; tokDist[ntok] = 0; tokPos[ntok] = pos; ntok++;
        insertAt(pos + 1);
        pos++;
        next = m2;
        continue;
      }
    }
    if (m.len >= 3) {
      tokSym[ntok] = lenSymbol(m.len); tokLen[ntok] = m.len; tokDist[ntok] = m.dist; tokPos[ntok] = pos; ntok++;
      for (let k = 1; k < m.len; k++) insertAt(pos + k);
      pos += m.len;
    } else {
      tokSym[ntok] = data[pos]; tokLen[ntok] = 0; tokDist[ntok] = 0; tokPos[ntok] = pos; ntok++;
      pos++;
    }
  }
  return { sym: tokSym.subarray(0, ntok), len: tokLen.subarray(0, ntok), dist: tokDist.subarray(0, ntok), pos: tokPos.subarray(0, ntok), n: ntok };
}

// Fixed-Huffman code lengths.
function fixedLitLen(s) {
  if (s < 144) return 8;
  if (s < 256) return 9;
  if (s < 280) return 7;
  return 8;
}

// Run-length encode code lengths for a dynamic header. Returns items
// [symbol, extraValue, extraBits] and the code-length symbol frequencies.
function rleLengths(lens, total) {
  const items = [];
  const clFreq = new Uint32Array(19);
  let i = 0;
  while (i < total) {
    const v = lens[i];
    let run = 1;
    while (i + run < total && lens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); items.push([18, take - 11, 7]); clFreq[18]++; r -= take; }
      if (r >= 3) { items.push([17, r - 3, 3]); clFreq[17]++; r = 0; }
      while (r > 0) { items.push([0, 0, 0]); clFreq[0]++; r--; }
    } else {
      items.push([v, 0, 0]); clFreq[v]++;
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); items.push([16, take - 3, 2]); clFreq[16]++; r -= take; }
      while (r > 0) { items.push([v, 0, 0]); clFreq[v]++; r--; }
    }
    i += run;
  }
  return { items, clFreq };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Encode one block of tokens [from, to). Chooses fixed vs dynamic by bit cost.
function encodeBlock(bw, toks, from, to, isLast) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  let hasMatch = false;
  let extraBits = 0;
  for (let i = from; i < to; i++) {
    const s = toks.sym[i];
    litFreq[s]++;
    if (s >= 257) {
      hasMatch = true;
      const ds = distSymbol(toks.dist[i]);
      distFreq[ds]++;
      extraBits += LEN_EXT[s - 257] + DIST_EXT[ds];
    }
  }
  litFreq[256]++;
  // Fixed-Huffman cost.
  let fixedCost = 3 + extraBits + litFreq[256] * 7;
  for (let s = 0; s < 286; s++) if (litFreq[s]) fixedCost += litFreq[s] * fixedLitLen(s);
  for (let d = 0; d < 30; d++) if (distFreq[d]) fixedCost += distFreq[d] * 5;
  // Dynamic-Huffman cost.
  let dynCost = Infinity, dyn = null;
  if (hasMatch) {
    const litLens = huffmanLengths(litFreq, 15);
    const distLens = huffmanLengths(distFreq, 15);
    if (litLens !== null && distLens !== null && lengthsValid(litLens, 15) && lengthsValid(distLens, 15)) {
      let hlit = 257, hdist = 1;
      for (let s = 285; s >= 257; s--) if (litLens[s]) { hlit = s + 1; break; }
      for (let d = 29; d >= 0; d--) if (distLens[d]) { hdist = d + 1; break; }
      const total = hlit + hdist;
      const combined = new Uint8Array(total);
      combined.set(litLens.subarray(0, hlit), 0);
      combined.set(distLens.subarray(0, hdist), hlit);
      const { items, clFreq } = rleLengths(combined, total);
      const clLens = huffmanLengths(clFreq, 7);
      if (clLens !== null && lengthsValid(clLens, 7)) {
        let hclen = 4;
        for (let i = 18; i >= 4; i--) if (clLens[CL_ORDER[i]]) { hclen = i + 1; break; }
        let cost = 3 + 5 + 5 + 4 + 3 * hclen + extraBits + litLens[256];
        for (let s = 0; s < 286; s++) if (litFreq[s]) cost += litFreq[s] * litLens[s];
        for (let d = 0; d < 30; d++) if (distFreq[d]) cost += distFreq[d] * distLens[d];
        for (const [sym, , eb] of items) cost += clLens[sym] + eb;
        dynCost = cost;
        dyn = { litLens, distLens, hlit, hdist, hclen, clLens, items };
      }
    }
  }
  if (dyn === null || fixedCost <= dynCost) {
    // Fixed Huffman block.
    bw.write(isLast ? 1 : 0, 1);
    bw.write(1, 2);
    for (let i = from; i < to; i++) {
      const s = toks.sym[i];
      if (s < 256) bw.write(reverseBits(s < 144 ? (0x30 + s) : s < 256 ? (0x190 + (s - 144)) : 0, fixedLitLen(s)), fixedLitLen(s));
      else {
        if (s < 280) bw.write(reverseBits(s - 256, 7), 7);
        else bw.write(reverseBits(0xc0 + (s - 280), 8), 8);
        bw.write(toks.len[i] - LEN_BASE[s - 257], LEN_EXT[s - 257]);
        const ds = distSymbol(toks.dist[i]);
        bw.write(reverseBits(ds, 5), 5);
        bw.write(toks.dist[i] - DIST_BASE[ds], DIST_EXT[ds]);
      }
    }
    bw.write(reverseBits(0, 7), 7); // end of block: symbol 256, 7-bit code 0
    return;
  }
  // Dynamic Huffman block.
  const { litLens, distLens, hlit, hdist, hclen, clLens, items } = dyn;
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  const clCodes = canonicalCodes(clLens);
  bw.write(isLast ? 1 : 0, 1);
  bw.write(2, 2);
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.write(clLens[CL_ORDER[i]], 3);
  for (const [sym, val, eb] of items) {
    bw.write(reverseBits(clCodes.codes[sym], clLens[sym]), clLens[sym]);
    if (eb) bw.write(val, eb);
  }
  for (let i = from; i < to; i++) {
    const s = toks.sym[i];
    if (s < 256) bw.write(reverseBits(litCodes.codes[s], litLens[s]), litLens[s]);
    else {
      bw.write(reverseBits(litCodes.codes[s], litLens[s]), litLens[s]);
      bw.write(toks.len[i] - LEN_BASE[s - 257], LEN_EXT[s - 257]);
      const ds = distSymbol(toks.dist[i]);
      bw.write(reverseBits(distCodes.codes[ds], distLens[ds]), distLens[ds]);
      bw.write(toks.dist[i] - DIST_BASE[ds], DIST_EXT[ds]);
    }
  }
  bw.write(reverseBits(litCodes.codes[256], litLens[256]), litLens[256]);
}

const BLOCK_BYTES = 262144;

// Raw DEFLATE stream of `data`.
function deflateRaw(data) {
  const toks = tokenize(data);
  const bounds = [0];
  let nextBound = BLOCK_BYTES;
  for (let i = 0; i < toks.n; i++) {
    if (toks.pos[i] >= nextBound) { bounds.push(i); nextBound += BLOCK_BYTES; }
  }
  bounds.push(toks.n);
  const bw = new BitWriter();
  for (let b = 0; b < bounds.length - 1; b++) {
    encodeBlock(bw, toks, bounds[b], bounds[b + 1], b === bounds.length - 2);
  }
  bw.finish();
  return Uint8Array.from(bw.bytes);
}

function zlibWrap(rawDeflate, rawData) {
  const out = new Uint8Array(2 + rawDeflate.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(rawDeflate, 2);
  const ad = adler32(rawData);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

// ---------------------------------------------------------------- PNG write
function pngFile(width, height, form, idat) {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width); dv.setUint32(4, height);
  ihdr[8] = 8; ihdr[9] = form.colourType;
  const chunks = [['IHDR', ihdr]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  out.set(SIG, 0);
  const v = new DataView(out.buffer);
  let at = 8;
  for (const [type, d] of chunks) {
    v.setUint32(at, d.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(d, at + 8);
    v.setUint32(at + 8 + d.length, crc32(out, at + 4, at + 8 + d.length));
    at += 12 + d.length;
  }
  return out;
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const bytes = new Uint8Array(readFileSync(join(I, id, 'image.png')));
  const { width, height, rgba } = decodePng(bytes);
  const info = analyse(rgba);
  const best = pickBest(rgba, width, height, info);
  const mine = zlibWrap(deflateRaw(best.raw), best.raw);
  const z9 = deflateSync(best.raw, { level: 9, memLevel: 9 });
  const idat = mine.length <= z9.length ? mine : z9;
  const png = pngFile(width, height, best.form, idat);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
  console.error(`${id}: ct=${best.form.colourType} filter=${best.choice} raw=${best.raw.length} mine=${mine.length} z9=${z9.length} png=${png.length}`);
}
