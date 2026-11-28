// PNG Squeezer — lossless PNG recompressor for make.fun png-squeeze-01.
// Reads each /input/<id>/image.png (1280x720 RGBA), rewrites it as the smallest
// lossless PNG it can: colour-type reduction (palette / grey / tRNS key), a
// per-row filter chosen by the minimum-sum heuristic (plus fixed-filter and
// fewest-pairs trials), and zlib level 9. Deterministic: same input bytes
// always produce the same output bytes. Node 22, no dependencies.
import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- PNG file
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function chunkBytes(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdr(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d;
}

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    out.set(chunkBytes(type, data), at);
    at += 12 + data.length;
  }
  return out;
}

// ---------------------------------------------------------------- filters
// PNG filter types: 0 None, 1 Sub, 2 Up, 3 Average, 4 Paeth.
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Filter one row. `cur` and `prev` are raw sample rows (prev null on row 0).
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev ? prev[i] : 0;
    const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else pred = paeth(left, up, upLeft);
    out[i] = (cur[i] - pred) & 0xff;
  }
}

// Undo one filtered row, in place on `row` (which holds filtered bytes).
function unfilterRow(type: number, row: Uint8Array, prev: Uint8Array | null, bpp: number): void {
  const n = row.length;
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? row[i - bpp] : 0;
    const up = prev ? prev[i] : 0;
    const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else if (type === 4) pred = paeth(left, up, upLeft);
    row[i] = (row[i] + pred) & 0xff;
  }
}

// Sum of absolute values of the row's bytes read as signed (-128..127).
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---------------------------------------------------------------- decode
interface Decoded {
  width: number;
  height: number;
  colourType: number;
  rgba: Uint8Array; // always expanded to RGBA
}

function decodePng(bytes: Uint8Array): Decoded {
  if (bytes.length < 8) throw new Error('too short');
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('bad signature');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  while (at + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      colourType = data[9];
      if (data[8] !== 8) throw new Error('bit depth not 8');
    } else if (type === 'PLTE') {
      plte = data.slice();
    } else if (type === 'tRNS') {
      trns = data.slice();
    } else if (type === 'IDAT') {
      idat.push(data);
      idatLen += len;
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  const idatAll = new Uint8Array(idatLen);
  let off = 0;
  for (const d of idat) {
    idatAll.set(d, off);
    off += d.length;
  }
  const raw = inflateSync(idatAll);
  const channels = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const ftype = raw[rowStart];
    const row = raw.subarray(rowStart + 1, rowStart + 1 + stride);
    // Unfilter into a scratch copy so `prev` keeps the raw samples.
    const cur = new Uint8Array(row);
    unfilterRow(ftype, cur, y === 0 ? null : prev, channels);
    prev.set(cur);
    const dst = y * width * 4;
    if (colourType === 6) {
      rgba.set(cur, dst);
    } else if (colourType === 2) {
      for (let x = 0; x < width; x++) {
        rgba[dst + x * 4] = cur[x * 3];
        rgba[dst + x * 4 + 1] = cur[x * 3 + 1];
        rgba[dst + x * 4 + 2] = cur[x * 3 + 2];
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) {
        const g = cur[x];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0; x < width; x++) {
        const g = cur[x * 2];
        rgba[dst + x * 4] = g;
        rgba[dst + x * 4 + 1] = g;
        rgba[dst + x * 4 + 2] = g;
        rgba[dst + x * 4 + 3] = cur[x * 2 + 1];
      }
    } else if (colourType === 3) {
      // Palette: index -> PLTE rgb, alpha from tRNS (default opaque).
      if (!plte) throw new Error('palette image without PLTE');
      for (let x = 0; x < width; x++) {
        const idx = cur[x];
        rgba[dst + x * 4] = plte[idx * 3];
        rgba[dst + x * 4 + 1] = plte[idx * 3 + 1];
        rgba[dst + x * 4 + 2] = plte[idx * 3 + 2];
        rgba[dst + x * 4 + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    // tRNS key for grey (type 0) and RGB (type 2): a single sample value that
    // becomes transparent. Apply after the opaque expansion above.
    if (trns && (colourType === 0 || colourType === 2)) {
      if (colourType === 0) {
        const key = (trns[0] << 8) | trns[1];
        for (let x = 0; x < width; x++) {
          if (cur[x] === key) rgba[dst + x * 4 + 3] = 0;
        }
      } else {
        const kr = (trns[0] << 8) | trns[1];
        const kg = (trns[2] << 8) | trns[3];
        const kb = (trns[4] << 8) | trns[5];
        for (let x = 0; x < width; x++) {
          if (cur[x * 3] === kr && cur[x * 3 + 1] === kg && cur[x * 3 + 2] === kb) {
            rgba[dst + x * 4 + 3] = 0;
          }
        }
      }
    }
  }
  return { width, height, colourType, rgba };
}

// ---------------------------------------------------------------- analyse
interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
  count: number;
}

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const map = new Map<number, Colour>();
  let many = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      const c = map.get(key);
      if (c) c.count++;
      else if (map.size >= 256) many = true;
      else map.set(key, { r, g, b, a, count: 1 });
    }
  }
  return { opaque, grey, colours: many ? null : [...map.values()] };
}

// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every pixel is opaque or that exact value at alpha 0, and no
// opaque pixel uses that value. Returns the value (grey byte, or 24-bit RGB)
// or null.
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

// ---------------------------------------------------------------- forms
interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array; // width*height*bpp, row-major
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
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

function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance'): Form {
  const lum = (c: Colour) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb; // transparent entries first: short tRNS
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || (x.r - y.r) || (x.g - y.g) || (x.b - y.b);
    return y.count - x.count || (x.r - y.r) || (x.g - y.g) || (x.b - y.b);
  });
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set((c.r << 24) | (c.g << 16) | (c.b << 8) | c.a, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    indices[i] = index.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3])!;
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms; // palette holds it in a third of RGB's bytes or less
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) {
      trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
  }
  const bpp = ct === 0 ? 1 : ct === 4 ? 2 : ct === 2 ? 3 : 4;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------- filtering
// Filter every row of `samples` by one strategy and return the raw data
// (filter byte + filtered row, per row). Strategies: a fixed filter type
// 0-4, 'minsum' (per row, the filter with the smallest signed sum), or
// 'pairs' (per row, the filter with the fewest distinct byte pairs).
type Strategy = number | 'minsum' | 'pairs';

function filteredData(samples: Uint8Array, width: number, height: number, bpp: number, strategy: Strategy): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof strategy === 'number') {
      raw[at] = strategy;
      filterRow(strategy, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost: number;
      if (strategy === 'minsum') {
        cost = signedSum(trial[t]);
      } else {
        // fewest distinct neighbouring byte pairs
        let n = 0;
        stamp++;
        for (let i = 1; i < stride; i++) {
          const pair = (trial[t][i - 1] << 8) | trial[t][i];
          if (seen[pair] !== stamp) {
            seen[pair] = stamp;
            n++;
          }
        }
        cost = n;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------- encode
function encodePng(form: Form, width: number, height: number, raw: Uint8Array, level: number): Uint8Array {
  const idat = deflateSync(raw, { level });
  const chunks: [string, Uint8Array][] = [['IHDR', ihdr(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Compress one image: try every form and every filter strategy, keep the
// smallest final PNG (screened at zlib level 6, winner re-packed at 9).
function compressImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const strategies: Strategy[] = [0, 1, 2, 3, 4, 'minsum', 'pairs'];
  let best: { bytes: number; form: Form; raw: Uint8Array } | null = null;
  for (const form of formsOf(rgba)) {
    for (const strategy of strategies) {
      const raw = filteredData(form.samples, width, height, form.bpp, strategy);
      const trial = deflateSync(raw, { level: 6 });
      const bytes = trial.length + (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
      if (best === null || bytes < best.bytes) {
        best = { bytes, form, raw };
      }
    }
  }
  // Re-pack the winner at level 9.
  return encodePng(best!.form, width, height, best!.raw, 9);
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const src = join(I, id, 'image.png');
  const image = decodePng(new Uint8Array(readFileSync(src)));
  const out = compressImage(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
