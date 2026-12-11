// Animated GIF encoder: one shared 255-colour palette (median cut), index 255 = transparent,
// changed-rectangle optimisation for opaque clips, LZW per GIF89a spec.

export interface GifOptions {
  width: number;
  height: number;
  transparent: boolean; // keep alpha (pixels < 50% alpha become transparent)
  matte: [number, number, number]; // colour semi-transparent edges are blended onto
  dither: boolean;
  loop: number; // 0 = forever
}

const TRANSP = 255;

export class GifEncoder {
  private opts: GifOptions;
  private palette: Uint8Array | null = null; // 256*3
  private lut = new Int16Array(32768).fill(-1);
  private chunks: Uint8Array[] = [];
  private prev: Uint8Array | null = null;
  private delayCarry = 0;

  constructor(opts: GifOptions) { this.opts = opts; }

  /** Build the palette from sample frames (RGBA). Call once before addFrame. */
  buildPalette(samples: Uint8ClampedArray[]) {
    const hist = new Uint32Array(32768);
    const total = samples.reduce((s, f) => s + f.length / 4, 0);
    const step = Math.max(1, Math.floor(total / 600000));
    for (const f of samples) {
      for (let i = 0; i < f.length; i += 4 * step) {
        const px = this.prepPixel(f, i);
        if (px < 0) continue;
        hist[px]++;
      }
    }
    this.palette = medianCut(hist, 255);
    this.writeHeader();
  }

  /** returns 15-bit key or -1 for transparent */
  private prepPixel(f: Uint8ClampedArray, i: number): number {
    let r = f[i], g = f[i + 1], b = f[i + 2];
    const a = f[i + 3];
    if (this.opts.transparent) {
      if (a < 128) return -1;
      if (a < 255) {
        const t = a / 255, [mr, mg, mb] = this.opts.matte;
        r = r * t + mr * (1 - t); g = g * t + mg * (1 - t); b = b * t + mb * (1 - t);
      }
    } else if (a < 255) {
      const t = a / 255, [mr, mg, mb] = this.opts.matte;
      r = r * t + mr * (1 - t); g = g * t + mg * (1 - t); b = b * t + mb * (1 - t);
    }
    return ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
  }

  private nearest(key: number): number {
    const c = this.lut[key];
    if (c >= 0) return c;
    const r = ((key >> 10) & 31) * 8 + 4, g = ((key >> 5) & 31) * 8 + 4, b = (key & 31) * 8 + 4;
    const p = this.palette!;
    let best = 0, bd = 1e9;
    for (let i = 0; i < 255; i++) {
      const dr = p[i * 3] - r, dg = p[i * 3 + 1] - g, db = p[i * 3 + 2] - b;
      const d = dr * dr * 2 + dg * dg * 4 + db * db * 3;
      if (d < bd) { bd = d; best = i; }
    }
    this.lut[key] = best;
    return best;
  }

  private writeHeader() {
    const { width: w, height: h, loop } = this.opts;
    const out: number[] = [];
    for (const ch of 'GIF89a') out.push(ch.charCodeAt(0));
    out.push(w & 255, w >> 8, h & 255, h >> 8, 0xf7, TRANSP, 0);
    const pal = this.palette!;
    for (let i = 0; i < 768; i++) out.push(pal[i] ?? 0);
    out.push(0x21, 0xff, 0x0b);
    for (const ch of 'NETSCAPE2.0') out.push(ch.charCodeAt(0));
    out.push(3, 1, loop & 255, loop >> 8, 0);
    this.chunks.push(new Uint8Array(out));
  }

  /** delayMs is this frame's display time. */
  addFrame(rgba: Uint8ClampedArray, delayMs: number) {
    const { width: w, height: h, transparent, dither } = this.opts;
    const idx = new Uint8Array(w * h);
    const bayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
    for (let y = 0, i = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i++) {
        const o = i * 4;
        if (dither) {
          const a = rgba[o + 3];
          if (transparent && a < 128) { idx[i] = TRANSP; continue; }
          const d = (bayer[(y & 3) * 4 + (x & 3)] - 7.5) * 0.9;
          let r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
          if (a < 255) { const t = a / 255, [mr, mg, mb] = this.opts.matte; r = r * t + mr * (1 - t); g = g * t + mg * (1 - t); b = b * t + mb * (1 - t); }
          r = clamp(r + d); g = clamp(g + d); b = clamp(b + d);
          idx[i] = this.nearest(((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3));
        } else {
          const k = this.prepPixel(rgba, o);
          idx[i] = k < 0 ? TRANSP : this.nearest(k);
        }
      }
    }
    // frame delay in centiseconds, carrying rounding error so long clips stay in sync
    const exact = delayMs / 10 + this.delayCarry;
    const cs = Math.max(2, Math.round(exact));
    this.delayCarry = exact - cs;

    let x0 = 0, y0 = 0, x1 = w - 1, y1 = h - 1;
    let data = idx;
    let disposal = transparent ? 2 : 1;
    if (!transparent && this.prev) {
      // crop to changed rectangle, unchanged pixels inside become transparent
      x0 = w; y0 = h; x1 = -1; y1 = -1;
      for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i++) {
        if (idx[i] !== this.prev[i]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      }
      if (x1 < 0) { x0 = 0; y0 = 0; x1 = 0; y1 = 0; }
      const cw = x1 - x0 + 1, chh = y1 - y0 + 1;
      data = new Uint8Array(cw * chh);
      for (let y = 0; y < chh; y++) for (let x = 0; x < cw; x++) {
        const s = (y + y0) * w + x + x0;
        data[y * cw + x] = idx[s] === this.prev[s] ? TRANSP : idx[s];
      }
      disposal = 1;
    }
    if (!transparent) this.prev = idx;
    const cw = x1 - x0 + 1, chh = y1 - y0 + 1;
    const head = [0x21, 0xf9, 4, (disposal << 2) | 1, cs & 255, cs >> 8, TRANSP, 0,
      0x2c, x0 & 255, x0 >> 8, y0 & 255, y0 >> 8, cw & 255, cw >> 8, chh & 255, chh >> 8, 0];
    this.chunks.push(new Uint8Array(head));
    this.chunks.push(lzw(data, 8));
  }

  finish(): Blob {
    this.chunks.push(new Uint8Array([0x3b]));
    return new Blob(this.chunks as BlobPart[], { type: 'image/gif' });
  }
}

const clamp = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v | 0);

function medianCut(hist: Uint32Array, maxColors: number): Uint8Array {
  type Box = { keys: number[]; count: number };
  const keys: number[] = [];
  for (let k = 0; k < 32768; k++) if (hist[k]) keys.push(k);
  const pal = new Uint8Array(768);
  if (!keys.length) return pal;
  const ch = (k: number, c: number) => (c === 0 ? (k >> 10) & 31 : c === 1 ? (k >> 5) & 31 : k & 31);
  const boxes: Box[] = [{ keys, count: keys.reduce((s, k) => s + hist[k], 0) }];
  while (boxes.length < maxColors) {
    // split the box with the largest (range * population)
    let bi = -1, bestScore = 0, bestCh = 0;
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      if (b.keys.length < 2) continue;
      for (let c = 0; c < 3; c++) {
        let mn = 31, mx = 0;
        for (const k of b.keys) { const v = ch(k, c); if (v < mn) mn = v; if (v > mx) mx = v; }
        const score = (mx - mn) * Math.sqrt(b.count) * (c === 1 ? 1.2 : 1);
        if (score > bestScore) { bestScore = score; bi = i; bestCh = c; }
      }
    }
    if (bi < 0) break;
    const b = boxes[bi];
    b.keys.sort((a, c) => ch(a, bestCh) - ch(c, bestCh));
    let acc = 0, cut = 0;
    for (; cut < b.keys.length - 1; cut++) { acc += hist[b.keys[cut]]; if (acc >= b.count / 2) break; }
    if (cut >= b.keys.length - 1) cut = b.keys.length - 2; // both halves must keep at least one colour
    const left = b.keys.slice(0, cut + 1), right = b.keys.slice(cut + 1);
    const sum = (arr: number[]) => arr.reduce((s, k) => s + hist[k], 0);
    boxes.splice(bi, 1, { keys: left, count: sum(left) }, { keys: right, count: sum(right) });
  }
  // box means, then a few k-means passes over the histogram to tighten the palette
  let cent = boxes.map((b) => {
    let r = 0, g = 0, bl = 0, n = 0;
    for (const k of b.keys) { const c = hist[k]; r += ch(k, 0) * c; g += ch(k, 1) * c; bl += ch(k, 2) * c; n += c; }
    return n ? [r / n, g / n, bl / n] : [0, 0, 0];
  });
  for (let it = 0; it < 3; it++) {
    const acc = cent.map(() => [0, 0, 0, 0]);
    for (const k of keys) {
      const r = ch(k, 0), g = ch(k, 1), bl = ch(k, 2);
      let best = 0, bd = 1e9;
      for (let i = 0; i < cent.length; i++) { const c = cent[i]; const d = (c[0] - r) ** 2 * 2 + (c[1] - g) ** 2 * 4 + (c[2] - bl) ** 2 * 3; if (d < bd) { bd = d; best = i; } }
      const a = acc[best], c = hist[k]; a[0] += r * c; a[1] += g * c; a[2] += bl * c; a[3] += c;
    }
    cent = cent.map((c, i) => (acc[i][3] ? [acc[i][0] / acc[i][3], acc[i][1] / acc[i][3], acc[i][2] / acc[i][3]] : c));
  }
  // 5-bit bucket centre -> 8-bit (bucket v covers v*8 .. v*8+7)
  cent.forEach((c, i) => { for (let j = 0; j < 3; j++) pal[i * 3 + j] = Math.min(255, Math.round(c[j] * 8 + 4 * (c[j] / 31) + (c[j] >= 30.5 ? 3 : 0))); });
  return pal;
}

function lzw(pixels: Uint8Array, minCode: number): Uint8Array {
  const out: number[] = [minCode];
  const block: number[] = [];
  let cur = 0, curBits = 0;
  const clear = 1 << minCode, eoi = clear + 1;
  let codeSize = minCode + 1;
  let next = eoi + 1;
  let dict = new Map<number, number>();
  const emit = (code: number) => {
    cur |= code << curBits; curBits += codeSize;
    while (curBits >= 8) {
      block.push(cur & 255); cur >>>= 8; curBits -= 8;
      if (block.length === 255) { out.push(255, ...block); block.length = 0; }
    }
  };
  emit(clear);
  let prefix = pixels[0];
  for (let i = 1; i < pixels.length; i++) {
    const k = pixels[i];
    const key = prefix * 256 + k;
    const found = dict.get(key);
    if (found !== undefined) { prefix = found; continue; }
    emit(prefix);
    if (next < 4096) {
      dict.set(key, next++);
      if (next > (1 << codeSize) && codeSize < 12) codeSize++;
    } else {
      emit(clear);
      dict = new Map(); next = eoi + 1; codeSize = minCode + 1;
    }
    prefix = k;
  }
  emit(prefix);
  emit(eoi);
  if (curBits > 0) { block.push(cur & 255); }
  if (block.length) out.push(block.length, ...block);
  out.push(0);
  return new Uint8Array(out);
}
