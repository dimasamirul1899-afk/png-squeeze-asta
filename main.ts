// png-squeeze-asta: a lossless PNG recompressor written from scratch.
// Pipeline per image: decode the stored PNG, reduce the colour type
// (palette / grey / grey+alpha / RGB / RGBA, grey preferred over palette
// when every pixel is grey and opaque), then try two filter strategies —
// no filter at all, and a per-row fewest-distinct-byte-pairs choice — and
// keep the one our own DEFLATE compresses smaller. The compressor is a
// lazy-matching LZ77 (3-byte hash chains, fixed depth 512) with a
// dynamic-Huffman encoder (length-limited codes, Kraft repair) over fixed
// 128 KiB blocks. All work budgets are fixed counts — no clock, no random
// source, no environment reads — so two runs write byte-identical output.
import { inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC / Adler
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ------------------------------------------------------------- PNG decoding
const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];

function paethPred(a, b, c) {
  const p = a + b - c;
  const pa = p >= a ? p - a : a - p;
  const pb = p >= b ? p - b : b - p;
  const pc = p >= c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode any bit-depth-8, non-interlaced PNG of colour type 0/2/3/4/6 to RGBA.
function decodePng(file) {
  for (let i = 0; i < 8; i++) if (file[i] !== PNG_SIG[i]) throw new Error('bad PNG signature');
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let at = 8;
  let width = 0, height = 0, colourType = 6;
  let palette = null, trns = null;
  const idat = [];
  while (at < file.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(file[at + 4], file[at + 5], file[at + 6], file[at + 7]);
    const data = file.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0); height = dv.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
      colourType = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    else throw new Error('unexpected chunk ' + type);
  }
  const bpp = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('bad inflated length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paethPred(a, b, c);
      }
    } else throw new Error('bad filter ' + ft);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ------------------------------------------------------------- bit writer
class BitWriter {
  constructor() { this.out = []; this.acc = 0; this.cnt = 0; }
  put(val, len) {
    this.acc |= (val & ((1 << len) - 1)) << this.cnt;
    this.cnt += len;
    while (this.cnt >= 8) { this.out.push(this.acc & 255); this.acc >>>= 8; this.cnt -= 8; }
  }
  align() { if (this.cnt > 0) { this.out.push(this.acc & 255); this.acc = 0; this.cnt = 0; } }
  bytes() { return Uint8Array.from(this.out); }
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | ((code >> i) & 1); }
  return r;
}

// ------------------------------------------- length-limited Huffman builder
// freqs: Int32Array of symbol frequencies. Returns {lengths, codes} where
// codes hold the canonical Huffman codes bit-reversed for DEFLATE emission.
// Tree built by heap, depths clamped to maxLen, Kraft restored by the
// classic overflow fix, then lengths re-assigned shortest-first to the most
// frequent symbols (same multiset of lengths, so the code stays valid).
function buildHuffman(freqs, maxLen) {
  const nSym = freqs.length;
  const syms = [];
  for (let s = 0; s < nSym; s++) if (freqs[s] > 0) syms.push(s);
  const lengths = new Int32Array(nSym);
  const codes = new Int32Array(nSym);
  if (syms.length === 0) return { lengths, codes };
  if (syms.length === 1) { lengths[syms[0]] = 1; codes[syms[0]] = 0; return { lengths, codes }; }
  // Heap of tree nodes: {f, s (-1 = internal), l, r}. Smallest first.
  const nodes = syms.map((s) => ({ f: freqs[s], s, l: -1, r: -1 }));
  const heap = nodes.map((_, i) => i);
  const less = (a, b) => nodes[a].f < nodes[b].f || (nodes[a].f === nodes[b].f && nodes[a].s < nodes[b].s);
  const heapDown = (i, n) => {
    for (;;) {
      const l = 2 * i + 1, r = l + 1;
      let m = i;
      if (l < n && less(heap[l], heap[m])) m = l;
      if (r < n && less(heap[r], heap[m])) m = r;
      if (m === i) break;
      const t = heap[i]; heap[i] = heap[m]; heap[m] = t; i = m;
    }
  };
  for (let i = (heap.length >> 1) - 1; i >= 0; i--) heapDown(i, heap.length);
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) { heap[0] = last; heapDown(0, heap.length); }
    return top;
  };
  const push = (idx) => {
    heap.push(idx);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      const t = heap[i]; heap[i] = heap[p]; heap[p] = t; i = p;
    }
  };
  while (heap.length > 1) {
    const a = pop(), b = pop();
    nodes.push({ f: nodes[a].f + nodes[b].f, s: -1, l: a, r: b });
    push(nodes.length - 1);
  }
  const root = heap[0];
  const depth = new Int32Array(nodes.length);
  const stack = [root];
  depth[root] = 0;
  const blCount = new Int32Array(maxLen + 1);
  let overflow = 0;
  while (stack.length > 0) {
    const idx = stack.pop();
    const nd = nodes[idx];
    if (nd.s >= 0) {
      let d = depth[idx];
      if (d === 0) d = 1; // single-symbol tree handled above; keep safe
      if (d > maxLen) { d = maxLen; overflow++; }
      lengths[nd.s] = d;
      blCount[d]++;
    } else {
      depth[nd.l] = depth[idx] + 1; depth[nd.r] = depth[idx] + 1;
      stack.push(nd.l, nd.r);
    }
  }
  if (overflow > 0) {
    // Restore the Kraft sum: each step moves one leaf down a level and
    // drops one overflowed code at maxLen.
    do {
      let bits = maxLen - 1;
      while (blCount[bits] === 0) bits--;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxLen]--;
      overflow -= 2;
    } while (overflow > 0);
    // Re-assign lengths: shortest codes to the most frequent symbols.
    const order = syms.slice().sort((a, b) => freqs[b] - freqs[a] || a - b);
    let oi = 0;
    for (let len = 1; len <= maxLen; len++) {
      for (let k = 0; k < blCount[len]; k++) lengths[order[oi++]] = len;
    }
  }
  // Guarantee a valid prefix code: the overflow fix can leave the Kraft
  // sum a hair over 1 when the clamped leaves were very deep, so lengthen
  // the least frequent symbols that still have room until Kraft <= 1.
  // (Kraft units are 2^-maxLen; lengthening L -> L+1 removes 2^-(L+1).)
  const kraftLimit = 1 << maxLen;
  let kraftSum = 0;
  for (const s of syms) kraftSum += 1 << (maxLen - lengths[s]);
  if (kraftSum > kraftLimit) {
    const orderAsc = syms.slice().sort((a, b) => freqs[a] - freqs[b] || a - b);
    while (kraftSum > kraftLimit) {
      let picked = -1;
      for (const s of orderAsc) if (lengths[s] < maxLen) { picked = s; break; }
      if (picked < 0) break; // unreachable while n <= 2^maxLen
      kraftSum -= 1 << (maxLen - lengths[picked] - 1);
      lengths[picked]++;
    }
  }
  // Canonical codes, then bit-reversed for emission.
  const nextCode = new Int32Array(maxLen + 1);
  const cnt = new Int32Array(maxLen + 1);
  for (const s of syms) cnt[lengths[s]]++;
  let code = 0;
  for (let len = 1; len <= maxLen; len++) {
    code = (code + cnt[len - 1]) << 1;
    nextCode[len] = code;
  }
  for (const s of syms) {
    const len = lengths[s];
    codes[s] = reverseBits(nextCode[len]++, len);
  }
  return { lengths, codes };
}

// ------------------------------------------------------------- DEFLATE tables
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lengthCode(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distCode(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}

// ------------------------------------------------------- LZ77 lazy matching
// Fixed work: hash chains, at most MAX_CHAIN candidates per position, early
// exit at NICE_LENGTH. Symbols: sym[i] = literal byte (0..255) or length
// code + 257 (257..285); len[i] = match length (0 for literal); dist[i] =
// match distance (0 for literal). bounds[k] = first symbol index whose
// input position reaches k * BLOCK_INPUT bytes.
const MAX_CHAIN = 512;
const NICE_LENGTH = 258;
const MIN_MATCH = 3;
const MAX_MATCH = 258;
const BLOCK_INPUT = 131072;

function lz77(data) {
  const n = data.length;
  const head = new Int32Array(65536);
  head.fill(-1);
  const prev = new Int32Array(n);
  const sym = new Int32Array(n + 1);
  const mlen = new Int32Array(n + 1);
  const mdist = new Int32Array(n + 1);
  const bounds = [0];
  let nsym = 0;
  let nextBound = BLOCK_INPUT;

  const hashAt = (p) => (((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & 0xffff);
  const longestAt = (pos, limit, minLen) => {
    // Returns {len, dist} of the longest match at pos (len 0 if none);
    // only matches strictly longer than minLen count.
    const h = hashAt(pos);
    let cand = head[h];
    let bestLen = minLen, bestDist = 0;
    let steps = 0;
    const maxLen = Math.min(MAX_MATCH, n - pos);
    if (maxLen < MIN_MATCH) return { len: 0, dist: 0 };
    while (cand >= 0 && steps < MAX_CHAIN) {
      const dist = pos - cand;
      if (dist > 32768) break;
      steps++;
      // The hash covers 3 bytes, so a collision can share the hash with
      // different bytes: verify them before crediting any match length.
      if (data[cand] !== data[pos] || data[cand + 1] !== data[pos + 1] || data[cand + 2] !== data[pos + 2]) {
        cand = prev[cand];
        continue;
      }
      let len = 3;
      const maxCmp = Math.min(maxLen, limit);
      while (len < maxCmp && data[cand + len] === data[pos + len]) len++;
      if (len > bestLen) {
        bestLen = len; bestDist = dist;
        if (len >= NICE_LENGTH) break;
      }
      cand = prev[cand];
    }
    return { len: bestLen > minLen ? bestLen : 0, dist: bestDist };
  };
  const insert = (p) => {
    if (p + 2 >= n) return;
    const h = hashAt(p);
    prev[p] = head[h];
    head[h] = p;
  };

  let pos = 0;
  while (pos < n) {
    if (pos >= nextBound) { bounds.push(nsym); nextBound += BLOCK_INPUT; }
    const m1 = pos + MIN_MATCH <= n ? longestAt(pos, MAX_MATCH, 0) : { len: 0, dist: 0 };
    if (m1.len >= MIN_MATCH) {
      // Lazy: is the match at pos+1 longer?
      let take = true;
      if (pos + 1 + MIN_MATCH <= n) {
        const m2 = longestAt(pos + 1, MAX_MATCH, m1.len);
        if (m2.len > m1.len) take = false;
      }
      if (take) {
        sym[nsym] = 257 + lengthCode(m1.len);
        mlen[nsym] = m1.len;
        mdist[nsym] = m1.dist;
        nsym++;
        for (let k = 0; k < m1.len; k++) insert(pos + k);
        pos += m1.len;
        continue;
      }
    }
    sym[nsym] = data[pos];
    mlen[nsym] = 0;
    mdist[nsym] = 0;
    nsym++;
    insert(pos);
    pos++;
  }
  bounds.push(nsym);
  return { sym: sym.subarray(0, nsym), len: mlen.subarray(0, nsym), dist: mdist.subarray(0, nsym), bounds };
}

// ------------------------------------------------- dynamic Huffman emission
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// RLE-encode the code-length sequence (lit/len lengths then dist lengths)
// into [symbol, extraValue] pairs using 16/17/18.
function rleLengths(lengths) {
  const out = [];
  let i = 0;
  const total = lengths.length;
  while (i < total) {
    const v = lengths[i];
    let run = 1;
    while (i + run < total && lengths[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const c = Math.min(r, 138); out.push([18, c - 11]); r -= c; }
      if (r >= 3) { out.push([17, r - 3]); r = 0; }
      while (r-- > 0) out.push([0, 0]);
    } else {
      out.push([v, 0]);
      let r = run - 1;
      while (r >= 3) { const c = Math.min(r, 6); out.push([16, c - 3]); r -= c; }
      while (r-- > 0) out.push([v, 0]);
    }
    i += run;
  }
  return out;
}

function emitBlock(w, lz, s0, s1, isFinal, litHuff, distHuff) {
  w.put(isFinal ? 1 : 0, 1);
  w.put(2, 2); // dynamic Huffman
  const litLen = litHuff.lengths, distLen = distHuff.lengths;
  let hlit = 286, hdist = 30;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const allLens = new Int32Array(hlit + hdist);
  allLens.set(litLen.subarray(0, hlit), 0);
  allLens.set(distLen.subarray(0, hdist), hlit);
  const rle = rleLengths(allLens);
  const clFreq = new Int32Array(19);
  for (const [s] of rle) clFreq[s]++;
  // A one-symbol code-length alphabet needs a dummy second symbol.
  let clCount = 0;
  for (let s = 0; s < 19; s++) if (clFreq[s] > 0) clCount++;
  if (clCount === 1) {
    for (let s = 0; s < 19; s++) if (clFreq[s] === 0) { clFreq[s] = 1; break; }
  }
  const clHuff = buildHuffman(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clHuff.lengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.put(hlit - 257, 5);
  w.put(hdist - 1, 5);
  w.put(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.put(clHuff.lengths[CL_ORDER[k]], 3);
  for (const [s, extra] of rle) {
    w.put(clHuff.codes[s], clHuff.lengths[s]);
    if (s === 16) w.put(extra, 2);
    else if (s === 17) w.put(extra, 3);
    else if (s === 18) w.put(extra, 7);
  }
  for (let i = s0; i < s1; i++) {
    const s = lz.sym[i];
    if (s < 256) {
      w.put(litHuff.codes[s], litHuff.lengths[s]);
    } else {
      const lc = s - 257;
      w.put(litHuff.codes[s], litHuff.lengths[s]);
      const len = lz.len[i];
      w.put(len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCode(lz.dist[i]);
      w.put(distHuff.codes[dc], distHuff.lengths[dc]);
      w.put(lz.dist[i] - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  // Every block — final or not — ends with the end-of-block symbol 256;
  // without it the decoder reads the next block's header as symbols.
  w.put(litHuff.codes[256], litHuff.lengths[256]);
}

// Compress `data` (already filtered) with our own DEFLATE: one lazy LZ77
// pass, then fixed-size dynamic-Huffman blocks. Returns the raw deflate
// bytes (no zlib wrapper).
function deflateOwn(data) {
  const lz = lz77(data);
  const w = new BitWriter();
  const nBlocks = lz.bounds.length - 1;
  for (let b = 0; b < nBlocks; b++) {
    const s0 = lz.bounds[b], s1 = lz.bounds[b + 1];
    const isFinal = b === nBlocks - 1;
    const litFreq = new Int32Array(286);
    const distFreq = new Int32Array(30);
    for (let i = s0; i < s1; i++) {
      const s = lz.sym[i];
      if (s < 256) litFreq[s]++;
      else {
        litFreq[s]++;
        distFreq[distCode(lz.dist[i])]++;
      }
    }
    litFreq[256] = 1; // end of block (emitted only in the final block)
    // Keep each alphabet at two or more symbols so the tables stay valid.
    let litCount = 0, distCount = 0;
    for (let s = 0; s < 286; s++) if (litFreq[s] > 0) litCount++;
    for (let s = 0; s < 30; s++) if (distFreq[s] > 0) distCount++;
    if (litCount === 1) { for (let s = 0; s < 286; s++) if (litFreq[s] === 0) { litFreq[s] = 1; break; } }
    if (distCount === 0) distFreq[0] = 1;
    else if (distCount === 1) { for (let s = 0; s < 30; s++) if (distFreq[s] === 0) { distFreq[s] = 1; break; } }
    const litHuff = buildHuffman(litFreq, 15);
    const distHuff = buildHuffman(distFreq, 15);
    emitBlock(w, lz, s0, s1, isFinal, litHuff, distHuff);
  }
  w.align();
  return w.bytes();
}

function zlibWrap(deflated, raw) {
  const out = new Uint8Array(2 + deflated.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(deflated, 2);
  const ad = adler32(raw);
  out[2 + deflated.length] = (ad >>> 24) & 255;
  out[2 + deflated.length + 1] = (ad >>> 16) & 255;
  out[2 + deflated.length + 2] = (ad >>> 8) & 255;
  out[2 + deflated.length + 3] = ad & 255;
  return out;
}

// ------------------------------------------------------- PNG filter choice
function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPred(a, b, c);
    }
  }
}

// Fixed-filter variant: every row the same filter type.
function fixedFilter(samples, width, height, bpp, type) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    filterRowInto(type, cur, prev, bpp, trial);
    raw[y * (stride + 1)] = type;
    raw.set(trial, y * (stride + 1) + 1);
  }
  return raw;
}

// Fewest-distinct-byte-pairs filter choice: for each row, try all five
// filters and keep the one whose filtered row holds the fewest distinct
// pairs of neighbouring bytes. A row with few distinct pairs has long runs
// of repeated byte pairs, which the match finder turns into long matches.
function pairsFilter(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride)];
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let best = 0, bestN = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trial[t]);
      stamp++;
      let n = 0;
      const row = trial[t];
      for (let i = 1; i < row.length; i++) {
        const p = (row[i - 1] << 8) | row[i];
        if (seen[p] !== stamp) { seen[p] = stamp; n++; }
      }
      if (n < bestN) { bestN = n; best = t; }
    }
    raw[y * (stride + 1)] = best;
    raw.set(trial[best], y * (stride + 1) + 1);
  }
  return raw;
}

// Try the two filter strategies that win on screenshots — no filter at all
// (raw bytes keep long cross-row matches intact) and the fewest-pairs
// per-row choice — and keep the one our own DEFLATE compresses smaller.
// The choice is made by the real compressor, not by a proxy: a cheap
// proxy (zlib level 1) misranks these two, because the long-range matches
// that make unfiltered data win only appear in a deep search.
function selectFiltered(rep, width, height) {
  const cands = [
    fixedFilter(rep.samples, width, height, rep.bpp, 0),
    pairsFilter(rep.samples, width, height, rep.bpp),
  ];
  let bestRaw = cands[0], bestDeflated = null;
  for (const raw of cands) {
    const d = deflateOwn(raw);
    if (bestDeflated === null || d.length < bestDeflated.length) {
      bestDeflated = d;
      bestRaw = raw;
    }
  }
  return { raw: bestRaw, deflated: bestDeflated };
}

// --------------------------------------------------- representation choice
function analyze(rgba) {
  const n = rgba.length >> 2;
  const map = new Map();
  let allOpaque = true, allGrey = true;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    if (map.size <= 256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      if (!map.has(key)) map.set(key, map.size);
    }
  }
  return { distinct: map.size, map, allOpaque, allGrey };
}

function adjacencyCost(idx, width, height, remap) {
  let cost = 0;
  for (let y = 0; y < height; y++) {
    const o = y * width;
    let prev = remap ? remap[idx[o]] : idx[o];
    for (let x = 1; x < width; x++) {
      const v = remap ? remap[idx[o + x]] : idx[o + x];
      cost += v >= prev ? v - prev : prev - v;
      prev = v;
    }
  }
  return cost;
}

// Build the samples for the best representation. Returns
// {samples, bpp, colourType, palette, trns}.
function chooseRepresentation(img) {
  const { width, height, rgba } = img;
  const n = width * height;
  const a = analyze(rgba);
  if (a.allGrey && a.allOpaque) {
    // Grey with no alpha: colour type 0 is the same one byte a pixel as a
    // palette of the grey values, minus the PLTE chunk.
    const samples = new Uint8Array(n);
    for (let i = 0; i < n; i++) samples[i] = rgba[i * 4];
    return { samples, bpp: 1, colourType: 0, palette: null, trns: null };
  }
  if (a.distinct <= 256) {
    // Palette. Order entries by first occurrence, then try luminance order
    // and keep whichever gives the smaller horizontal index adjacency cost.
    const colors = new Array(a.distinct);
    for (const [key, idx] of a.map) colors[idx] = key;
    const idx = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const key = ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
      idx[i] = a.map.get(key);
    }
    const costA = adjacencyCost(idx, width, height, null);
    const order = colors.map((_, i) => i);
    const lum = (key) => (((key >>> 24) & 255) * 299 + ((key >>> 16) & 255) * 587 + ((key >>> 8) & 255) * 114);
    order.sort((x, y) => lum(colors[x]) - lum(colors[y]) || colors[x] - colors[y]);
    const remap = new Int32Array(a.distinct);
    for (let i = 0; i < order.length; i++) remap[order[i]] = i;
    const costB = adjacencyCost(idx, width, height, remap);
    let palette = colors;
    if (costB < costA) {
      for (let i = 0; i < n; i++) idx[i] = remap[idx[i]];
      palette = order.map((i) => colors[i]);
    }
    const plte = new Uint8Array(a.distinct * 3);
    const alphas = new Uint8Array(a.distinct);
    let lastNonOpaque = -1;
    for (let e = 0; e < a.distinct; e++) {
      const key = palette[e];
      plte[e * 3] = (key >>> 24) & 255;
      plte[e * 3 + 1] = (key >>> 16) & 255;
      plte[e * 3 + 2] = (key >>> 8) & 255;
      alphas[e] = key & 255;
      if (alphas[e] !== 255) lastNonOpaque = e;
    }
    const trns = lastNonOpaque >= 0 ? alphas.subarray(0, lastNonOpaque + 1) : null;
    return { samples: idx, bpp: 1, colourType: 3, palette: plte, trns };
  }
  if (a.allGrey) {
    const samples = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) { samples[i * 2] = rgba[i * 4]; samples[i * 2 + 1] = rgba[i * 4 + 3]; }
    return { samples, bpp: 2, colourType: 4, palette: null, trns: null };
  }
  if (a.allOpaque) {
    const samples = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) { samples[i * 3] = rgba[i * 4]; samples[i * 3 + 1] = rgba[i * 4 + 1]; samples[i * 3 + 2] = rgba[i * 4 + 2]; }
    return { samples, bpp: 3, colourType: 2, palette: null, trns: null };
  }
  return { samples: rgba, bpp: 4, colourType: 6, palette: null, trns: null };
}

// ------------------------------------------------------------- PNG writing
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_SIG, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0); out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2); out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; d[9] = colourType;
  return d;
}

function encodeImage(img) {
  const rep = chooseRepresentation(img);
  const { raw, deflated } = selectFiltered(rep, img.width, img.height);
  const chunks = [['IHDR', ihdrOf(img.width, img.height, rep.colourType)]];
  if (rep.palette !== null) chunks.push(['PLTE', rep.palette]);
  if (rep.trns !== null) chunks.push(['tRNS', rep.trns]);
  chunks.push(['IDAT', zlibWrap(deflated, raw)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ------------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const img = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const png = encodeImage(img);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
