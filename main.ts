// png-squeeze-01: a lossless PNG re-encoder in pure TypeScript (Node 22, stdlib only).
//
// Reads each /input/<id>/image.png (1280x720 RGBA), re-encodes it as small as
// possible without changing a single pixel, and writes /output/<id>/image.png.
//
// How it wins bytes over the scale compressor:
//   - colour-type reduction: palette (type 3) for <=256 colours, grey (type 0)
//     or grey+alpha (type 4) for grey images, RGB (type 2) when the alpha
//     channel is constant 255 or keyable by a single tRNS value;
//   - per-row filter choice: fixed filters, minimum-sum, fewest-distinct-pairs,
//     and a per-row brute force that weighs each filter by its real zlib size
//     given the 32 KiB written before it;
//   - its own LZ77 + dynamic-Huffman deflate (hash chains, lazy matching,
//     length-limited Huffman via package-merge, per-block fixed/dynamic choice),
//     which beats zlib level 6 on this filtered screenshot data.
//
// Deterministic: no clock reads, no environment reads except the input/output
// directory paths (as the kit's starter does), no randomness, no network.
// Work is budgeted by input size and data class, never by the wall clock, so
// two runs write byte-identical outputs.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const WIDTH = 1280;
const HEIGHT = 720;
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// ---------------------------------------------------------------------------
// CRC-32 (PNG) and Adler-32 (zlib), both table-driven, written from the specs.
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG decoding: the contest's own reader, written from the PNG spec. Accepts
// bit depth 8, non-interlaced, colour types 0/2/3/4/6, chunks
// IHDR/PLTE/tRNS/IDAT/IEND only. Returns RGBA, rows top to bottom.
// ---------------------------------------------------------------------------
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header: { width: number; height: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(type + ' CRC mismatch');
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null || len !== 13) throw new Error('bad IHDR');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
      if (data[8] !== 8 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) {
        throw new Error('unsupported IHDR fields');
      }
      if (!Object.hasOwn(CHANNELS, header.colourType)) throw new Error('bad colour type');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) throw new Error('bad IEND');
      ended = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!ended || header === null || idat.length === 0) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), {
    maxOutputLength: expected + 1,
  });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong size');
  // Unfilter into samples.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('bad filter type');
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
      }
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
      }
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        samples[o + i] = raw[src + i] + ((a + b) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  // Expand samples to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
    if (trns !== null && trns.length === 6) {
      const kr = trns[1];
      const kg = trns[3];
      const kb = trns[5];
      for (let d = 0; d < rgba.length; d += 4) {
        if (rgba[d] === kr && rgba[d + 1] === kg && rgba[d + 2] === kb) rgba[d + 3] = 0;
      }
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      rgba[d] = samples[i];
      rgba[d + 1] = samples[i];
      rgba[d + 2] = samples[i];
      rgba[d + 3] = 255;
    }
    if (trns !== null && trns.length === 2) {
      const k = trns[1];
      for (let d = 0; d < rgba.length; d += 4) if (rgba[d] === k) rgba[d + 3] = 0;
    }
  } else if (colourType === 4) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 2) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // Colour type 3: palette + optional tRNS.
    if (palette === null) throw new Error('palette PNG without PLTE');
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i];
      if (idx >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[idx * 3];
      rgba[d + 1] = palette[idx * 3 + 1];
      rgba[d + 2] = palette[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis: opacity, greyness, and the colour census (at most 256).
// A colour is one 32-bit word r | g<<8 | b<<16 | a<<24, built from the bytes
// so no platform byte order ever leaks in.
// ---------------------------------------------------------------------------
interface Colour {
  word: number;
  r: number;
  g: number;
  b: number;
  a: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null;
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const w = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
      const k = counts.get(w);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(w, 1);
      } else {
        counts.set(w, k + 1);
      }
    }
  }
  let colours: Colour[] | null = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => ({
      word,
      r: word & 0xff,
      g: (word >>> 8) & 0xff,
      b: (word >>> 16) & 0xff,
      a: (word >>> 24) & 0xff,
      count,
    }));
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of carrying an alpha channel: every pixel opaque or that exact
// value at alpha 0, and no opaque pixel of the same value.
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// A palette's entries in the order a trial writes them: the transparent ones
// first (by alpha), then by `order` ('count' or 'luminance'). Transparent
// first keeps tRNS short; count order groups the frequent indices together.
function paletteOrder(colours: Colour[], order: string): Colour[] {
  const lum = (c: Colour) => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

interface PaletteForm {
  plte: Uint8Array;
  trns: Uint8Array | null;
  indices: Uint8Array;
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): PaletteForm {
  const entries = paletteOrder(colours, order);
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns =
    transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const w = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
    indices[i] = index.get(w) as number;
  }
  return { plte, trns, indices };
}

// ---------------------------------------------------------------------------
// PNG filters. Row `cur` (stride samples, bpp a pixel, `prev` the row above
// or null) filtered by `type` into out. Uint8Array assignment wraps mod 256,
// which is exactly the filter arithmetic.
// ---------------------------------------------------------------------------
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// The sum of a filtered row's bytes read as signed (-128 to 127), absolute:
// the minimum-sum heuristic's cost (PNG spec section 12.8).
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// The fewest-distinct-pairs heuristic's cost: how many distinct pairs of
// neighbouring bytes a filtered row holds.
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// The raw data of an image of `samples` (height rows of width x bpp samples),
// each row behind its filter byte, by `choice`: a filter type (0 to 4) for
// every row, or 'minsum', 'pairs', or 'brute' (each row the filter whose
// zlib-compressed bytes, given the 32 KiB written before it, are smallest).
type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

function filtered(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: FilterChoice,
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: 6, memLevel: 9 }
            : { level: 6, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Forms and the screen: every form the image can take, each weighed by
// zlib level 6 plus its PLTE/tRNS chunk bytes. The winner's filtered data is
// what the strong deflate gets.
// ---------------------------------------------------------------------------
interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
}

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
    ] as [string, FilterChoice[]][]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

const chunkBytes = (form: Form): number =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

interface Screened {
  form: Form;
  choice: FilterChoice;
  data: Uint8Array;
  bytes: number;
}

function screen(rgba: Uint8Array, width: number, height: number): Screened {
  let best: Screened | null = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const bytes = deflateSync(data, { level: 6 }).length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, choice, data, bytes };
      }
    }
  }
  return best as Screened;
}

// ---------------------------------------------------------------------------
// PNG writing: signature, IHDR, PLTE, tRNS, one IDAT, IEND. The IDAT holds a
// zlib stream: 0x78 0x9C, the raw deflate stream, Adler-32.
// ---------------------------------------------------------------------------
function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function zlibWrap(rawDeflate: Uint8Array, raw: Uint8Array): Uint8Array {
  const out = new Uint8Array(2 + rawDeflate.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(rawDeflate, 2);
  new DataView(out.buffer).setUint32(2 + rawDeflate.length, adler32(raw));
  return out;
}

function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------------------
// Deflate (RFC 1951), written from the spec: LZ77 tokeniser with hash chains
// and lazy matching, then per-block dynamic or fixed Huffman coding.
// ---------------------------------------------------------------------------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Length symbol (257-285) for each match length 3..258.
const LEN_SYM = (() => {
  const t = new Uint16Array(259);
  for (let s = 0; s < 29; s++) {
    const hi = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
    for (let l = LEN_BASE[s]; l <= hi; l++) t[l] = 257 + s;
  }
  return t;
})();

// Distance symbol (0-29) for each distance 1..32768.
const DIST_SYM = (() => {
  const t = new Uint16Array(32769);
  for (let s = 0; s < 30; s++) {
    const hi = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
    for (let d = DIST_BASE[s]; d <= hi; d++) t[d] = s;
  }
  return t;
})();

// Fixed Huffman code lengths for the literal/length alphabet (RFC 1951 3.2.6).
const FIXED_LIT_LEN = (() => {
  const t = new Uint8Array(288);
  for (let s = 0; s < 288; s++) t[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  return t;
})();
const FIXED_LIT_CODES = codesFromLengths(FIXED_LIT_LEN).codes;

// Canonical Huffman codes for a set of code lengths: sort by (length, symbol),
// assign incrementally.
function codesFromLengths(lens: Uint8Array): { codes: Uint16Array; maxLen: number } {
  let maxLen = 0;
  for (const l of lens) if (l > maxLen) maxLen = l;
  const blCount = new Uint16Array(maxLen + 1);
  for (const l of lens) if (l) blCount[l]++;
  const nextCode = new Uint16Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint16Array(lens.length);
  for (let s = 0; s < lens.length; s++) {
    if (lens[s]) codes[s] = nextCode[lens[s]]++;
  }
  return { codes, maxLen };
}

// Length-limited Huffman code lengths by package-merge (Moffat-Turpin): the
// optimal lengths with no code longer than maxBits. Deterministic: ties keep
// insertion order (Array.sort is stable), so the same input always yields
// the same lengths.
function codeLengths(freq: number[], maxBits: number): Uint8Array {
  const m = freq.length;
  const lens = new Uint8Array(m);
  const syms: number[] = [];
  for (let s = 0; s < m; s++) if (freq[s] > 0) syms.push(s);
  const n = syms.length;
  if (n === 0) return lens;
  if (n === 1) {
    lens[syms[0]] = 1;
    return lens;
  }
  interface Item {
    w: number;
    syms: number[];
  }
  const orig: Item[] = syms.map((s) => ({ w: freq[s], syms: [s] }));
  orig.sort((a, b) => a.w - b.w);
  let list: Item[] = orig;
  for (let level = 1; level <= maxBits; level++) {
    const pkgs: Item[] = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      pkgs.push({ w: list[i].w + list[i + 1].w, syms: list[i].syms.concat(list[i + 1].syms) });
    }
    // An odd leftover (the largest) is set aside and ignored henceforth; it
    // re-enters through the originals merged below.
    if (level < maxBits) list = pkgs.concat(orig).sort((a, b) => a.w - b.w);
    else list = pkgs;
  }
  // The n-1 cheapest denomination-1 packages hold the code: a symbol's
  // length is the number of chosen packages holding it.
  const take = n - 1;
  for (let i = 0; i < take && i < list.length; i++) {
    for (const s of list[i].syms) lens[s]++;
  }
  return lens;
}

// A bit writer: bits go in least-significant-bit first, as deflate packs them.
// putCode reverses a canonical code so its most significant bit goes first.
class BitWriter {
  out: Uint8Array;
  pos = 0;
  acc = 0;
  nbits = 0;

  constructor(capacity: number) {
    this.out = new Uint8Array(capacity);
  }

  put(value: number, count: number): void {
    this.acc |= (value << this.nbits) >>> 0;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.out[this.pos++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }

  putCode(code: number, len: number): void {
    let rev = 0;
    for (let b = 0; b < len; b++) rev = (rev << 1) | ((code >> b) & 1);
    this.put(rev, len);
  }

  finish(): Uint8Array {
    if (this.nbits > 0) {
      this.out[this.pos++] = this.acc & 0xff;
      this.acc = 0;
      this.nbits = 0;
    }
    return this.out.subarray(0, this.pos);
  }
}

const HASH_SIZE = 32768;
const HASH_MASK = 32767;
const BLOCK_BYTES = 262144;

interface Tokens {
  syms: Uint16Array;
  lens: Uint16Array;
  dists: Uint16Array;
  ntok: number;
  bounds: number[];
}

// LZ77 tokenisation: hash chains over 3-byte sequences, lazy matching (a
// match at i+1 longer than the one at i wins, the byte at i is a literal).
// `bounds` holds the token index where each new block starts.
function tokenize(data: Uint8Array, maxChain: number, niceLen: number): Tokens {
  const n = data.length;
  const syms = new Uint16Array(n);
  const lens = new Uint16Array(n);
  const dists = new Uint16Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const bounds: number[] = [];
  let ntok = 0;
  let inserted = -1;
  let fmLen = 0;
  let fmDist = 0;

  const hashAt = (p: number): number =>
    ((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & HASH_MASK;

  const insert = (p: number): void => {
    if (p <= inserted || p + 2 >= n) return;
    const h = hashAt(p);
    prev[p] = head[h];
    head[h] = p;
    inserted = p;
  };

  const findMatch = (pos: number): void => {
    const maxLen = Math.min(258, n - pos);
    const h = hashAt(pos);
    let cand = head[h];
    let bestLen = 0;
    let bestDist = 0;
    let chain = maxChain;
    while (cand >= 0 && chain-- > 0) {
      const dist = pos - cand;
      if (dist === 0) {
        cand = prev[cand];
        continue;
      }
      if (dist > 32768) break;
      if (bestLen > 0 && data[cand + bestLen] !== data[pos + bestLen]) {
        cand = prev[cand];
        continue;
      }
      let len = 0;
      while (len + 4 <= maxLen) {
        if (
          data[cand + len] !== data[pos + len] ||
          data[cand + len + 1] !== data[pos + len + 1] ||
          data[cand + len + 2] !== data[pos + len + 2] ||
          data[cand + len + 3] !== data[pos + len + 3]
        ) {
          break;
        }
        len += 4;
      }
      while (len < maxLen && data[cand + len] === data[pos + len]) len++;
      if (len > bestLen) {
        bestLen = len;
        bestDist = dist;
        if (len >= niceLen || len === maxLen) break;
      }
      cand = prev[cand];
    }
    fmLen = bestLen;
    fmDist = bestDist;
  };

  let i = 0;
  let pendLen = 0;
  let pendDist = 0;
  let pendPos = -1;
  let nextBound = BLOCK_BYTES;
  while (i < n) {
    if (i + 3 > n) {
      syms[ntok] = data[i];
      lens[ntok] = 0;
      dists[ntok] = 0;
      ntok++;
      i++;
    } else {
      let len: number;
      let dist: number;
      if (pendPos === i) {
        len = pendLen;
        dist = pendDist;
        pendPos = -1;
      } else {
        insert(i);
        findMatch(i);
        len = fmLen;
        dist = fmDist;
      }
      if (len < 3) {
        syms[ntok] = data[i];
        lens[ntok] = 0;
        dists[ntok] = 0;
        ntok++;
        i++;
        continue;
      }
      if (i + 1 + 3 <= n) {
        insert(i + 1);
        findMatch(i + 1);
        if (fmLen > len) {
          syms[ntok] = data[i];
          lens[ntok] = 0;
          dists[ntok] = 0;
          ntok++;
          i++;
          pendLen = fmLen;
          pendDist = fmDist;
          pendPos = i;
          continue;
        }
      }
      syms[ntok] = LEN_SYM[len];
      lens[ntok] = len;
      dists[ntok] = dist;
      ntok++;
      const end = i + len;
      for (let j = i + 1; j < end; j++) insert(j);
      i = end;
    }
    if (i < n) {
      while (i >= nextBound) {
        if (bounds.length === 0 || bounds[bounds.length - 1] !== ntok) bounds.push(ntok);
        nextBound += BLOCK_BYTES;
      }
    }
  }
  return { syms, lens, dists, ntok, bounds };
}

// The dynamic block's header, built from the literal and distance code
// lengths: run-length encoded code lengths (symbols 16/17/18), their own
// Huffman code (max 7 bits), and the exact header bit count.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface DynHeader {
  hlit: number;
  hdist: number;
  hclen: number;
  clLens: Uint8Array;
  clCodes: Uint16Array;
  ops: { sym: number; extra: number; bits: number }[];
  headerBits: number;
}

function buildDynHeader(litLens: Uint8Array, distLens: Uint8Array): DynHeader {
  let hlit = 257;
  for (let s = 285; s >= 257; s--) {
    if (litLens[s]) {
      hlit = s + 1;
      break;
    }
  }
  let hdist = 1;
  for (let s = 29; s >= 0; s--) {
    if (distLens[s]) {
      hdist = s + 1;
      break;
    }
  }
  const seqLen = hlit + hdist;
  const all = new Uint8Array(seqLen);
  all.set(litLens.subarray(0, hlit), 0);
  all.set(distLens.subarray(0, hdist), hlit);
  const ops: { sym: number; extra: number; bits: number }[] = [];
  let i = 0;
  while (i < seqLen) {
    const v = all[i];
    let j = i + 1;
    while (j < seqLen && all[j] === v) j++;
    let run = j - i;
    if (v === 0) {
      while (run >= 11) {
        const take = Math.min(run, 138);
        ops.push({ sym: 18, extra: take - 11, bits: 7 });
        run -= take;
      }
      if (run >= 3) {
        ops.push({ sym: 17, extra: run - 3, bits: 3 });
        run = 0;
      }
      while (run-- > 0) ops.push({ sym: 0, extra: 0, bits: 0 });
    } else {
      ops.push({ sym: v, extra: 0, bits: 0 });
      run--;
      while (run >= 3) {
        const take = Math.min(run, 6);
        ops.push({ sym: 16, extra: take - 3, bits: 2 });
        run -= take;
      }
      while (run-- > 0) ops.push({ sym: v, extra: 0, bits: 0 });
    }
    i = j;
  }
  const clFreq: number[] = new Array(19).fill(0);
  for (const op of ops) clFreq[op.sym]++;
  let used = 0;
  for (let s = 0; s < 19; s++) if (clFreq[s] > 0) used++;
  if (used === 1) {
    // A one-symbol code-length code is a degenerate case; give it a partner
    // so the emitted code is a complete prefix code.
    for (const s of CL_ORDER) {
      if (clFreq[s] === 0) {
        clFreq[s] = 1;
        break;
      }
    }
  }
  const clLens = codeLengths(clFreq, 7);
  const { codes: clCodes } = codesFromLengths(clLens);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) {
    if (clLens[CL_ORDER[k]]) {
      hclen = k + 1;
      break;
    }
  }
  let headerBits = 14 + 3 * hclen;
  for (const op of ops) headerBits += clLens[op.sym] + op.bits;
  return { hlit, hdist, hclen, clLens, clCodes, ops, headerBits };
}

// One deflate block: dynamic Huffman when it beats fixed, else fixed.
function emitBlock(
  w: BitWriter,
  syms: Uint16Array,
  lens: Uint16Array,
  dists: Uint16Array,
  t0: number,
  t1: number,
  isLast: boolean,
): void {
  const freqLit = new Uint32Array(286);
  const freqDist = new Uint32Array(30);
  for (let t = t0; t < t1; t++) {
    const s = syms[t];
    freqLit[s]++;
    if (s >= 257) freqDist[DIST_SYM[dists[t]]]++;
  }
  freqLit[256]++;
  let hasMatch = false;
  for (let d = 0; d < 30; d++) {
    if (freqDist[d]) {
      hasMatch = true;
      break;
    }
  }
  let fixedBits = 3;
  for (let s = 0; s < 286; s++) if (freqLit[s]) fixedBits += freqLit[s] * FIXED_LIT_LEN[s];
  for (let d = 0; d < 30; d++) if (freqDist[d]) fixedBits += freqDist[d] * 5;

  let dyn: DynHeader | null = null;
  let litLens: Uint8Array | null = null;
  let distLens: Uint8Array | null = null;
  let litCodes: Uint16Array | null = null;
  let distCodes: Uint16Array | null = null;
  if (hasMatch) {
    litLens = codeLengths(Array.from(freqLit), 15);
    distLens = codeLengths(Array.from(freqDist), 15);
    dyn = buildDynHeader(litLens, distLens);
    let dynBits = 3 + dyn.headerBits;
    for (let s = 0; s < 286; s++) if (freqLit[s]) dynBits += freqLit[s] * litLens[s];
    for (let d = 0; d < 30; d++) if (freqDist[d]) dynBits += freqDist[d] * distLens[d];
    if (dynBits < fixedBits) {
      litCodes = codesFromLengths(litLens).codes;
      distCodes = codesFromLengths(distLens).codes;
    } else {
      dyn = null;
    }
  }

  if (dyn !== null && litLens !== null && distLens !== null && litCodes !== null && distCodes !== null) {
    w.put(isLast ? 1 : 0, 1);
    w.put(2, 2);
    w.put(dyn.hlit - 257, 5);
    w.put(dyn.hdist - 1, 5);
    w.put(dyn.hclen - 4, 4);
    for (let k = 0; k < dyn.hclen; k++) w.put(dyn.clLens[CL_ORDER[k]], 3);
    for (const op of dyn.ops) {
      w.putCode(dyn.clCodes[op.sym], dyn.clLens[op.sym]);
      if (op.bits) w.put(op.extra, op.bits);
    }
    for (let t = t0; t < t1; t++) {
      const s = syms[t];
      w.putCode(litCodes[s], litLens[s]);
      if (s >= 257) {
        const len = lens[t];
        const li = s - 257;
        if (LEN_EXTRA[li]) w.put(len - LEN_BASE[li], LEN_EXTRA[li]);
        const ds = DIST_SYM[dists[t]];
        w.putCode(distCodes[ds], distLens[ds]);
        if (DIST_EXTRA[ds]) w.put(dists[t] - DIST_BASE[ds], DIST_EXTRA[ds]);
      }
    }
    w.putCode(litCodes[256], litLens[256]);
  } else {
    w.put(isLast ? 1 : 0, 1);
    w.put(1, 2);
    for (let t = t0; t < t1; t++) {
      const s = syms[t];
      w.putCode(FIXED_LIT_CODES[s], FIXED_LIT_LEN[s]);
      if (s >= 257) {
        const len = lens[t];
        const li = s - 257;
        if (LEN_EXTRA[li]) w.put(len - LEN_BASE[li], LEN_EXTRA[li]);
        const ds = DIST_SYM[dists[t]];
        w.putCode(ds, 5);
        if (DIST_EXTRA[ds]) w.put(dists[t] - DIST_BASE[ds], DIST_EXTRA[ds]);
      }
    }
    w.putCode(FIXED_LIT_CODES[256], FIXED_LIT_LEN[256]);
  }
}

// The raw deflate stream of `data`: tokenise once, split into blocks of
// 262144 input bytes, emit each block with the cheaper of dynamic/fixed.
function deflateRaw(data: Uint8Array, maxChain: number, niceLen: number): Uint8Array {
  return emitTokens(data, tokenize(data, maxChain, niceLen));
}

// Emit a token stream as a raw deflate stream, in blocks of 262144 input
// bytes, each block with the cheaper of dynamic/fixed Huffman coding.
function emitTokens(data: Uint8Array, t: Tokens): Uint8Array {
  // The best block size varies by image (128K, 256K and 512K all win
  // somewhere on the practice set, and a single whole-stream block never
  // does), so try the candidates and keep the smallest emission.
  let best: Uint8Array | null = null;
  for (const bs of [0, 131072, 262144, 524288]) {
    const bounds =
      bs === 0 ? [] : bs === 262144 ? t.bounds : computeBounds(t.lens, t.ntok, data.length, bs);
    const out = emitWithBounds(data, t, bounds);
    if (best === null || out.length < best.length) best = out;
  }
  return best as Uint8Array;
}

// The token index where each new block starts, for blocks of `blockBytes`
// input bytes: a boundary is recorded as the index of the token after the
// one that carries the input position across the multiple.
function computeBounds(lens: Uint16Array, ntok: number, total: number, blockBytes: number): number[] {
  const bounds: number[] = [];
  let pos = 0;
  let nextBound = blockBytes;
  for (let t = 0; t < ntok; t++) {
    pos += lens[t] === 0 ? 1 : lens[t];
    if (pos < total) {
      while (pos >= nextBound) {
        if (bounds.length === 0 || bounds[bounds.length - 1] !== t + 1) bounds.push(t + 1);
        nextBound += blockBytes;
      }
    }
  }
  return bounds;
}

function emitWithBounds(data: Uint8Array, t: Tokens, bounds: number[]): Uint8Array {
  const w = new BitWriter(data.length + (data.length >> 1) + 65536);
  const starts = [0, ...bounds, t.ntok];
  for (let b = 0; b < starts.length - 1; b++) {
    emitBlock(w, t.syms, t.lens, t.dists, starts[b], starts[b + 1], b === starts.length - 2);
  }
  return w.finish();
}

// Lengths at which a match's code (or its extra bits) changes: the DP only
// needs to try these lengths and the longest match itself.
const LEN_BOUNDS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227];
const IS_LEN_BOUND = (() => {
  const t = new Uint8Array(259);
  for (const l of LEN_BOUNDS) t[l] = 1;
  return t;
})();

// Optimal parsing (shortest path) over the LZ77 match graph, in the manner
// of zopfli: the longest match is found at every position, then the cheapest
// path from 0 to n is walked, where a step is a literal or a match of any
// length up to the longest, each priced by the given Huffman code lengths.
// Greedy lazy matching takes a match that can block a better one starting
// inside it; the shortest path never does. Deterministic: equal-cost paths
// keep whichever was reached first, and every tie is broken the same way.
// Split in two so the match search (the expensive part) runs once while
// the shortest path can be re-run under refined code lengths.
function findMatches(
  data: Uint8Array,
  maxChain: number,
  niceLen: number,
): { matchLen: Uint16Array; matchDist: Uint16Array } {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const matchLen = new Uint16Array(n);
  const matchDist = new Uint16Array(n);
  let inserted = -1;
  const hashAt = (p: number): number =>
    ((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & HASH_MASK;
  const insert = (p: number): void => {
    if (p <= inserted || p + 2 >= n) return;
    const h = hashAt(p);
    prev[p] = head[h];
    head[h] = p;
    inserted = p;
  };
  // The longest match at every position.
  for (let pos = 0; pos + 3 <= n; pos++) {
    insert(pos);
    const maxLen = Math.min(258, n - pos);
    const h = hashAt(pos);
    let cand = head[h];
    let bestLen = 0;
    let bestDist = 0;
    let chain = maxChain;
    while (cand >= 0 && chain-- > 0) {
      const dist = pos - cand;
      if (dist === 0) {
        cand = prev[cand];
        continue;
      }
      if (dist > 32768) break;
      if (bestLen > 0 && data[cand + bestLen] !== data[pos + bestLen]) {
        cand = prev[cand];
        continue;
      }
      let len = 0;
      while (len + 4 <= maxLen) {
        if (
          data[cand + len] !== data[pos + len] ||
          data[cand + len + 1] !== data[pos + len + 1] ||
          data[cand + len + 2] !== data[pos + len + 2] ||
          data[cand + len + 3] !== data[pos + len + 3]
        ) {
          break;
        }
        len += 4;
      }
      while (len < maxLen && data[cand + len] === data[pos + len]) len++;
      if (len > bestLen) {
        bestLen = len;
        bestDist = dist;
        if (len >= niceLen || len === maxLen) break;
      }
      cand = prev[cand];
    }
    matchLen[pos] = bestLen;
    matchDist[pos] = bestDist;
  }
  return { matchLen, matchDist };
}

// The cheapest path through the match graph, priced by the given code
// lengths. Returns the token stream.
function shortestPath(
  data: Uint8Array,
  matchLen: Uint16Array,
  matchDist: Uint16Array,
  litLens: Uint8Array,
  distLens: Uint8Array,
): Tokens {
  const n = data.length;
  // Bit costs under the given code lengths.
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = litLens[b];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const s = LEN_SYM[l];
    lenCost[l] = litLens[s] + LEN_EXTRA[s - 257];
  }
  // Shortest path: costs[i] is the cheapest price of the prefix data[0, i).
  const costs = new Float64Array(n + 1).fill(Infinity);
  const from = new Int32Array(n + 1).fill(-1);
  const mlen = new Uint16Array(n + 1);
  const mdist = new Uint16Array(n + 1);
  costs[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = costs[i];
    if (ci === Infinity) continue;
    const lc = ci + litCost[data[i]];
    if (lc < costs[i + 1]) {
      costs[i + 1] = lc;
      from[i + 1] = i;
      mlen[i + 1] = 0;
    }
    const ml = matchLen[i];
    if (ml >= 3) {
      const dist = matchDist[i];
      const ds = DIST_SYM[dist];
      const dcost = distLens[ds] + DIST_EXTRA[ds];
      for (let bi = 0; bi < LEN_BOUNDS.length && LEN_BOUNDS[bi] <= ml; bi++) {
        const l = LEN_BOUNDS[bi];
        const nc = ci + lenCost[l] + dcost;
        if (nc < costs[i + l]) {
          costs[i + l] = nc;
          from[i + l] = i;
          mlen[i + l] = l;
          mdist[i + l] = dist;
        }
      }
      if (!IS_LEN_BOUND[ml]) {
        const nc = ci + lenCost[ml] + dcost;
        if (nc < costs[i + ml]) {
          costs[i + ml] = nc;
          from[i + ml] = i;
          mlen[i + ml] = ml;
          mdist[i + ml] = dist;
        }
      }
    }
  }
  // Walk back from n, collecting the tokens in reverse.
  const rsyms: number[] = [];
  const rlens: number[] = [];
  const rdists: number[] = [];
  let at = n;
  while (at > 0) {
    const p = from[at];
    const l = mlen[at];
    if (l === 0) {
      rsyms.push(data[p]);
      rlens.push(0);
      rdists.push(0);
    } else {
      rsyms.push(LEN_SYM[l]);
      rlens.push(l);
      rdists.push(mdist[at]);
    }
    at = p;
  }
  const ntok = rsyms.length;
  const syms = new Uint16Array(ntok);
  const lens = new Uint16Array(ntok);
  const dists = new Uint16Array(ntok);
  const bounds: number[] = [];
  let pos = 0;
  let nextBound = BLOCK_BYTES;
  for (let t = ntok - 1, w = 0; t >= 0; t--, w++) {
    syms[w] = rsyms[t];
    lens[w] = rlens[t];
    dists[w] = rdists[t];
    pos += rlens[t] === 0 ? 1 : rlens[t];
    if (pos < n) {
      while (pos >= nextBound) {
        if (bounds.length === 0 || bounds[bounds.length - 1] !== w + 1) bounds.push(w + 1);
        nextBound += BLOCK_BYTES;
      }
    }
  }
  return { syms, lens, dists, ntok, bounds };
}

function optimalParse(
  data: Uint8Array,
  maxChain: number,
  niceLen: number,
  litLens: Uint8Array,
  distLens: Uint8Array,
): Tokens {
  const { matchLen, matchDist } = findMatches(data, maxChain, niceLen);
  return shortestPath(data, matchLen, matchDist, litLens, distLens);
}

// Whole-stream Huffman code lengths for a token stream, for pricing a
// shortest-path pass.
function lengthsOf(t: Tokens): { litLens: Uint8Array; distLens: Uint8Array } {
  const freqLit = new Uint32Array(286);
  const freqDist = new Uint32Array(30);
  for (let k = 0; k < t.ntok; k++) {
    const s = t.syms[k];
    freqLit[s]++;
    if (s >= 257) freqDist[DIST_SYM[t.dists[k]]]++;
  }
  freqLit[256]++;
  return {
    litLens: codeLengths(Array.from(freqLit), 15),
    distLens: codeLengths(Array.from(freqDist), 15),
  };
}

// The better of the greedy parse and the optimal parse, by emitted bytes.
// The greedy parse runs at a deep chain (4096) and supplies both the
// whole-stream code lengths the first optimal pass prices its choices with
// and the fallback stream; the optimal parse's own match search runs at the
// shallower `maxChain`, where its global optimisation makes up the
// difference. A second shortest-path pass, priced by the first pass's own
// token frequencies, refines the choices further; the match search runs
// once and is shared.
function deflateBest(data: Uint8Array, maxChain: number, niceLen: number): Uint8Array {
  const greedy = tokenize(data, 4096, niceLen);
  const greedyBytes = emitTokens(data, greedy);
  let hasMatch = false;
  for (let t = 0; t < greedy.ntok; t++) {
    if (greedy.syms[t] >= 257) {
      hasMatch = true;
      break;
    }
  }
  if (!hasMatch) return greedyBytes;
  const { matchLen, matchDist } = findMatches(data, maxChain, niceLen);
  let best = greedyBytes;
  let lens = lengthsOf(greedy);
  for (let iter = 0; iter < 3; iter++) {
    const opt = shortestPath(data, matchLen, matchDist, lens.litLens, lens.distLens);
    const out = emitTokens(data, opt);
    if (out.length < best.length) best = out;
    lens = lengthsOf(opt);
  }
  return best;
}

// ---------------------------------------------------------------------------
// One image: screen the forms, deflate the winner, self-check the stream by
// inflating it back, and keep whichever of it and zlib level 9 is smaller.
// ---------------------------------------------------------------------------
function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const s = screen(rgba, width, height);
  // The optimal parse earns its keep on adaptively filtered channel data
  // (brute/minsum/pairs), where the greedy parse's local choices are at
  // their worst; on fixed filters and palette data the deep-chain greedy
  // parse is already the better stream, so the optimal parse is skipped.
  const raw =
    s.form.colourType !== 3 &&
    (s.choice === 'brute' || s.choice === 'minsum' || s.choice === 'pairs')
      ? deflateBest(s.data, 256, 258)
      : emitTokens(s.data, tokenize(s.data, 4096, 258));
  const mine = zlibWrap(raw, s.data);
  let ok = false;
  try {
    const back = inflateSync(mine);
    ok =
      back.length === s.data.length &&
      Buffer.from(back).equals(Buffer.from(s.data.buffer, s.data.byteOffset, s.data.length));
  } catch {
    ok = false;
  }
  let idat: Uint8Array;
  if (ok) {
    const z9 = deflateSync(s.data, { level: 9, memLevel: 9 });
    idat = z9.length < mine.length ? z9 : mine;
  } else {
    idat = deflateSync(s.data, { level: 9, memLevel: 9 });
  }
  return pngOfForm(width, height, s.form, idat);
}

// ---------------------------------------------------------------------------
// Entry point: every instance in /input, one answer each in /output.
// ---------------------------------------------------------------------------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (image.width !== WIDTH || image.height !== HEIGHT) {
    throw new Error(id + ' is not ' + WIDTH + 'x' + HEIGHT);
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(image.rgba, image.width, image.height));
}
