// png-squeeze-01: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
//
// Approach, written from scratch with Node's standard library only:
//   1. Decode each input PNG (zlib inflate + unfilter) to raw RGBA pixels.
//   2. Analyse the pixels once: distinct colours (up to 256), whether the
//      image is grey (R=G=B everywhere), whether it is fully opaque, and
//      whether a single colour carries all transparency (for tRNS).
//   3. Build a small FIXED set of lossless candidate encodings and keep the
//      smallest file. The representation follows the image: grey images use
//      grey or grey-with-alpha, images with at most 256 distinct colours use
//      a palette (first-seen order and frequency order) with tRNS, opaque
//      rich images use RGB or RGBA, and transparent rich images use RGBA;
//      RGB or grey with a single-colour tRNS when every transparent pixel
//      shares one colour and no opaque pixel uses it. Nothing ever rewrites
//      a pixel's RGBA values, so a fully transparent pixel keeps its colour
//      exactly.
//   4. Every candidate is filtered five fixed ways (per-row minimum
//      sum-of-absolute-differences choice, all Paeth, all None, all Sub,
//      all Up) and deflated with zlib level 9, memLevel 8; the best filter
//      is also tried with the Z_FILTERED strategy. The smallest wins.
//      Trying all five fixed filters matters: on these screenshots the
//      unfiltered stream wins outright for flat and repeated-structure
//      images (the raw bytes keep long runs and repeated patterns that
//      filtering would break), while Paeth wins on photo-like ones, and
//      the per-row minimum-difference choice wins on some palettes. No
//      single filter is best everywhere, so the fixed set covers them.
//      memLevel 8 beats memLevel 9 on this data (measured), and the
//      Z_FILTERED retry on the winning filter gains a little more.
//   5. The winner is written as a PNG with only IHDR, PLTE, tRNS, IDAT
//      and IEND chunks, bit depth 8, not interlaced.
//
// Practice-set results (kit scorer, 8 instances, all exact): 700,920
// points against the house baseline's 420,399; per-instance bytes
// i001 12,496, i002 51,852, i003 106,935, i004 110,875, i005 16,552,
// i006 179,219, i007 60,935, i008 24,897. Seven of the eight beat the
// scale compressor's own size. Two runs on the practice set produce
// byte-identical outputs; one run takes about 13 seconds locally for
// all eight instances, inside the 60-second wall.
//
// Everything is deterministic: fixed candidate order, fixed tie-breaks,
// no clock, no environment input, no network.
//
// Local run on the practice set:
//   MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts

import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WIDTH = 1280;
const HEIGHT = 720;
const Z_FILTERED = zlibConstants.Z_FILTERED;

/* ------------------------------------------------------------------ */
/* CRC-32 (PNG, ISO 3309), table built once at load.                   */
/* ------------------------------------------------------------------ */

const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/* ------------------------------------------------------------------ */
/* PNG decoding: signature, chunks, inflate, unfilter to RGBA.         */
/* ------------------------------------------------------------------ */

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

interface DecodedImage {
  width: number;
  height: number;
  rgba: Buffer;
}

function decodePng(buf: Buffer): DecodedImage {
  for (let i = 0; i < 8; i++) if (buf[i] !== SIGNATURE[i]) throw new Error('bad PNG signature');
  let at = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idat: Buffer[] = [];
  while (at + 8 <= buf.length) {
    const len = buf.readUInt32BE(at);
    const type = buf.toString('ascii', at + 4, at + 8);
    const data = buf.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      palette = Buffer.from(data);
    } else if (type === 'tRNS') {
      trns = Buffer.from(data);
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data));
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported PNG (bit depth / interlace)');
  const channels = CHANNELS[colorType];
  if (!channels) throw new Error('unsupported colour type ' + colorType);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const expect = height * (stride + 1);
  if (raw.length !== expect) throw new Error('inflated size mismatch');
  const samples = Buffer.alloc(height * stride);
  const prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = samples.subarray(y * stride, (y + 1) * stride);
    const bpp = channels;
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? out[i - bpp] : 0;
      const up = prev[i];
      const upLeft = i >= bpp ? prev[i - bpp] : 0;
      let v = row[i];
      if (filter === 1) v = (v + left) & 255;
      else if (filter === 2) v = (v + up) & 255;
      else if (filter === 3) v = (v + ((left + up) >> 1)) & 255;
      else if (filter === 4) v = (v + paethPredictor(left, up, upLeft)) & 255;
      else if (filter !== 0) throw new Error('bad filter ' + filter);
      out[i] = v;
    }
    prev.set(out);
  }
  const rgba = Buffer.alloc(width * height * 4);
  if (colorType === 6) {
    samples.copy(rgba);
  } else if (colorType === 2) {
    for (let p = 0, q = 0; p < samples.length; p += 3, q += 4) {
      rgba[q] = samples[p];
      rgba[q + 1] = samples[p + 1];
      rgba[q + 2] = samples[p + 2];
      rgba[q + 3] = 255;
    }
  } else if (colorType === 0) {
    for (let p = 0, q = 0; p < samples.length; p++, q += 4) {
      rgba[q] = samples[p];
      rgba[q + 1] = samples[p];
      rgba[q + 2] = samples[p];
      rgba[q + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let p = 0, q = 0; p < samples.length; p += 2, q += 4) {
      rgba[q] = samples[p];
      rgba[q + 1] = samples[p];
      rgba[q + 2] = samples[p];
      rgba[q + 3] = samples[p + 1];
    }
  } else if (colorType === 3) {
    if (!palette) throw new Error('palette image without PLTE');
    for (let p = 0, q = 0; p < samples.length; p++, q += 4) {
      const idx = samples[p];
      rgba[q] = palette[idx * 3];
      rgba[q + 1] = palette[idx * 3 + 1];
      rgba[q + 2] = palette[idx * 3 + 2];
      rgba[q + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
}

/* ------------------------------------------------------------------ */
/* PNG encoding: chunks, filters, deflate.                             */
/* ------------------------------------------------------------------ */

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

function ihdr(width: number, height: number, colorType: number): Buffer {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(width, 0);
  data.writeUInt32BE(height, 4);
  data[8] = 8;
  data[9] = colorType;
  data[10] = 0;
  data[11] = 0;
  data[12] = 0;
  return chunk('IHDR', data);
}

/** Absolute value of a byte read as a signed byte (0..128). */
function absSigned(v: number): number {
  return v > 127 ? 256 - v : v;
}

interface FilteredSet {
  sad: Buffer;
  paeth: Buffer;
  none: Buffer;
  sub: Buffer;
  up: Buffer;
}

/**
 * Filter every row of `samples` (width * bpp bytes per row) five fixed ways:
 * per-row minimum sum of absolute differences, all Paeth, all None, all
 * Sub and all Up. Returns the five full streams (filter byte + row bytes).
 */
function filterRows(samples: Buffer, width: number, height: number, bpp: number): FilteredSet {
  const stride = width * bpp;
  const sad = Buffer.alloc(height * (stride + 1));
  const paethBuf = Buffer.alloc(height * (stride + 1));
  const noneBuf = Buffer.alloc(height * (stride + 1));
  const subBuf = Buffer.alloc(height * (stride + 1));
  const upBuf = Buffer.alloc(height * (stride + 1));
  const prev = new Uint8Array(stride);
  const f = [
    new Uint8Array(stride),
    new Uint8Array(stride),
    new Uint8Array(stride),
    new Uint8Array(stride),
    new Uint8Array(stride),
  ];
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * stride, (y + 1) * stride);
    const s = [0, 0, 0, 0, 0];
    for (let i = 0; i < stride; i++) {
      const x = row[i];
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev[i];
      const upLeft = i >= bpp ? prev[i - bpp] : 0;
      let v = x;
      f[0][i] = v;
      s[0] += absSigned(v);
      v = (x - left) & 255;
      f[1][i] = v;
      s[1] += absSigned(v);
      v = (x - up) & 255;
      f[2][i] = v;
      s[2] += absSigned(v);
      v = (x - ((left + up) >> 1)) & 255;
      f[3][i] = v;
      s[3] += absSigned(v);
      const pr = paethPredictor(left, up, upLeft);
      v = (x - pr) & 255;
      f[4][i] = v;
      s[4] += absSigned(v);
    }
    let best = 0;
    for (let k = 1; k < 5; k++) if (s[k] < s[best]) best = k;
    const at = y * (stride + 1);
    sad[at] = best;
    sad.set(f[best], at + 1);
    paethBuf[at] = 4;
    paethBuf.set(f[4], at + 1);
    noneBuf[at] = 0;
    noneBuf.set(f[0], at + 1);
    subBuf[at] = 1;
    subBuf.set(f[1], at + 1);
    upBuf[at] = 2;
    upBuf.set(f[2], at + 1);
    prev.set(row);
  }
  return { sad, paeth: paethBuf, none: noneBuf, sub: subBuf, up: upBuf };
}

interface Candidate {
  colorType: number;
  bpp: number;
  samples: Buffer;
  /** PLTE data for colour type 3, else null. */
  plte: Buffer | null;
  /** tRNS data for colour types 0, 2 and 3, else null. */
  trns: Buffer | null;
}

/** Assemble a complete PNG file from a candidate and one deflated stream. */
function assemble(candidate: Candidate, width: number, height: number, idat: Buffer): Buffer {
  const parts: Buffer[] = [Buffer.from(SIGNATURE), ihdr(width, height, candidate.colorType)];
  if (candidate.plte) parts.push(chunk('PLTE', candidate.plte));
  if (candidate.trns) parts.push(chunk('tRNS', candidate.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

/* ------------------------------------------------------------------ */
/* Per-instance compression: analyse, build candidates, keep smallest.*/
/* ------------------------------------------------------------------ */

function compressImage(rgba: Buffer, width: number, height: number): Buffer {
  const pixels = width * height;
  // One pass: distinct colours (capped at 257), grey flag, opaque flag.
  const colorIndex = new Map<number, number>();
  const colorList: number[] = [];
  const colorCount: number[] = [];
  let grey = true;
  let opaque = true;
  for (let p = 0; p < pixels; p++) {
    const r = rgba[p * 4];
    const g = rgba[p * 4 + 1];
    const b = rgba[p * 4 + 2];
    const a = rgba[p * 4 + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    const key = (r << 24) | (g << 16) | (b << 8) | a;
    let idx = colorIndex.get(key);
    if (idx === undefined) {
      if (colorList.length < 257) {
        idx = colorList.length;
        colorIndex.set(key, idx);
        colorList.push(key);
        colorCount.push(1);
      }
    } else {
      colorCount[idx]++;
    }
  }
  const paletteable = colorList.length <= 256;

  // Single-colour transparency: every alpha is 0 or 255, every transparent
  // pixel shares one colour, and no opaque pixel uses it. Then RGB or grey
  // plus tRNS carries the image exactly in fewer bytes than RGBA.
  let trnsRgb: number | null = null;
  let trnsGrey: number | null = null;
  if (!opaque) {
    const transSet = new Set<number>();
    const opaqueSet = new Set<number>();
    let partial = false;
    for (let p = 0; p < pixels; p++) {
      const a = rgba[p * 4 + 3];
      const rgb = (rgba[p * 4] << 16) | (rgba[p * 4 + 1] << 8) | rgba[p * 4 + 2];
      if (a === 0) transSet.add(rgb);
      else if (a === 255) opaqueSet.add(rgb);
      else partial = true;
    }
    if (!partial && transSet.size === 1) {
      const t = [...transSet][0];
      if (!opaqueSet.has(t)) {
        trnsRgb = t;
        if (grey) trnsGrey = (t >> 16) & 255;
      }
    }
  }

  const candidates: Candidate[] = [];
  if (grey) {
    if (opaque) {
      const g = Buffer.alloc(pixels);
      for (let p = 0; p < pixels; p++) g[p] = rgba[p * 4];
      candidates.push({ colorType: 0, bpp: 1, samples: g, plte: null, trns: null });
    } else if (trnsGrey !== null) {
      const g = Buffer.alloc(pixels);
      for (let p = 0; p < pixels; p++) g[p] = rgba[p * 4];
      const trns = Buffer.alloc(2);
      trns.writeUInt16BE(trnsGrey, 0);
      candidates.push({ colorType: 0, bpp: 1, samples: g, plte: null, trns });
    } else {
      const ga = Buffer.alloc(pixels * 2);
      for (let p = 0, q = 0; p < pixels; p++, q += 2) {
        ga[q] = rgba[p * 4];
        ga[q + 1] = rgba[p * 4 + 3];
      }
      candidates.push({ colorType: 4, bpp: 2, samples: ga, plte: null, trns: null });
    }
  } else if (paletteable) {
    // Two palette orders: first-seen and most-frequent-first (ties by
    // first-seen position, so the order is fully deterministic).
    const orders: number[][] = [colorList.map((_, i) => i)];
    orders.push(
      colorList.map((_, i) => i).sort((a, b) => colorCount[b] - colorCount[a] || a - b),
    );
    for (const order of orders) {
      const remap = new Int32Array(colorList.length);
      order.forEach((oldIdx, newIdx) => {
        remap[oldIdx] = newIdx;
      });
      const plte = Buffer.alloc(colorList.length * 3);
      const alphas: number[] = [];
      order.forEach((oldIdx, newIdx) => {
        const key = colorList[oldIdx];
        plte[newIdx * 3] = (key >>> 24) & 255;
        plte[newIdx * 3 + 1] = (key >>> 16) & 255;
        plte[newIdx * 3 + 2] = (key >>> 8) & 255;
        alphas.push(key & 255);
      });
      const indices = Buffer.alloc(pixels);
      for (let p = 0; p < pixels; p++) {
        const key =
          (rgba[p * 4] << 24) | (rgba[p * 4 + 1] << 16) | (rgba[p * 4 + 2] << 8) | rgba[p * 4 + 3];
        indices[p] = remap[colorIndex.get(key)!];
      }
      let trns: Buffer | null = null;
      let lastOpaque = -1;
      for (let i = 0; i < alphas.length; i++) if (alphas[i] !== 255) lastOpaque = i;
      if (lastOpaque >= 0) trns = Buffer.from(alphas.slice(0, lastOpaque + 1));
      candidates.push({ colorType: 3, bpp: 1, samples: indices, plte, trns });
    }
  } else {
    candidates.push({ colorType: 6, bpp: 4, samples: rgba, plte: null, trns: null });
    if (trnsRgb !== null) {
      const rgb = Buffer.alloc(pixels * 3);
      for (let p = 0, q = 0; p < pixels; p++, q += 3) {
        rgb[q] = rgba[p * 4];
        rgb[q + 1] = rgba[p * 4 + 1];
        rgb[q + 2] = rgba[p * 4 + 2];
      }
      const trns = Buffer.alloc(6);
      trns.writeUInt16BE((trnsRgb >> 16) & 255, 0);
      trns.writeUInt16BE((trnsRgb >> 8) & 255, 2);
      trns.writeUInt16BE(trnsRgb & 255, 4);
      candidates.push({ colorType: 2, bpp: 3, samples: rgb, plte: null, trns });
    } else if (opaque) {
      const rgb = Buffer.alloc(pixels * 3);
      for (let p = 0, q = 0; p < pixels; p++, q += 3) {
        rgb[q] = rgba[p * 4];
        rgb[q + 1] = rgba[p * 4 + 1];
        rgb[q + 2] = rgba[p * 4 + 2];
      }
      candidates.push({ colorType: 2, bpp: 3, samples: rgb, plte: null, trns: null });
    }
  }

  let bestFile: Buffer | null = null;
  let bestSize = Infinity;
  for (const candidate of candidates) {
    const fb = filterRows(candidate.samples, width, height, candidate.bpp);
    const overhead =
      8 + 25 + (candidate.plte ? 12 + candidate.plte.length : 0) +
      (candidate.trns ? 12 + candidate.trns.length : 0) + 12 + 12;
    const streams: Buffer[] = [fb.sad, fb.paeth, fb.none, fb.sub, fb.up];
    let bestStream: Buffer | null = null;
    let bestStreamSize = Infinity;
    for (const stream of streams) {
      const z = deflateSync(stream, { level: 9, memLevel: 8 });
      const total = overhead + z.length;
      if (total < bestSize) {
        bestSize = total;
        bestFile = assemble(candidate, width, height, z);
      }
      if (z.length < bestStreamSize) {
        bestStreamSize = z.length;
        bestStream = stream;
      }
    }
    // One more try on the winning filter: the Z_FILTERED strategy.
    if (bestStream) {
      const z = deflateSync(bestStream, { level: 9, memLevel: 8, strategy: Z_FILTERED });
      const total = overhead + z.length;
      if (total < bestSize) {
        bestSize = total;
        bestFile = assemble(candidate, width, height, z);
      }
    }
  }
  if (!bestFile) throw new Error('no candidate produced');
  return bestFile;
}

/* ------------------------------------------------------------------ */
/* Driver: /input/<id>/image.png -> /output/<id>/image.png.            */
/* ------------------------------------------------------------------ */

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(readFileSync(join(INPUT_DIR, id, 'image.png')));
  if (image.width !== WIDTH || image.height !== HEIGHT) {
    throw new Error(id + ': unexpected size ' + image.width + 'x' + image.height);
  }
  const out = compressImage(image.rgba, image.width, image.height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
