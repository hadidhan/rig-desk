// Minimal PSD reader for layered RGB(A) 8-bit files, as exported by Clip Studio Paint / Photoshop.
// Reads layers, groups (folders), names, opacity, visibility, clipping and blend mode.

export interface PsdNode {
  name: string;
  isGroup: boolean;
  children: PsdNode[];        // groups only, top -> bottom
  left: number; top: number; width: number; height: number;
  opacity: number;            // 0..1
  visible: boolean;
  clip: boolean;              // clipped to the layer below
  blend: string;              // 'normal' | 'multiply' | 'screen' | 'add' | 'overlay' ...
  pixels?: ImageData;         // layers only (null for empty layers)
}
export interface PsdFile { width: number; height: number; root: PsdNode[]; } // root: top -> bottom

const BLEND: Record<string, string> = {
  norm: 'normal', pass: 'normal', 'mul ': 'multiply', scrn: 'screen', lddg: 'add', 'lgCl': 'add', over: 'overlay',
  'dark': 'darken', 'lite': 'lighten', 'diss': 'normal', 'idiv': 'normal', 'lbrn': 'multiply', 'div ': 'screen',
  'sLit': 'overlay', 'hLit': 'overlay', 'vLit': 'overlay', 'lLit': 'overlay', 'pLit': 'overlay', 'hMix': 'normal',
  'diff': 'normal', 'smud': 'normal', 'fsub': 'normal', 'fdiv': 'normal', 'hue ': 'normal', 'sat ': 'normal', 'colr': 'normal', 'lum ': 'normal',
};

class Reader {
  p = 0;
  dv: DataView;
  constructor(public u8: Uint8Array) { this.dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength); }
  u8_() { return this.u8[this.p++]; }
  u16() { const v = this.dv.getUint16(this.p); this.p += 2; return v; }
  i16() { const v = this.dv.getInt16(this.p); this.p += 2; return v; }
  u32() { const v = this.dv.getUint32(this.p); this.p += 4; return v; }
  i32() { const v = this.dv.getInt32(this.p); this.p += 4; return v; }
  str(n: number) { let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(this.u8[this.p + i]); this.p += n; return s; }
  skip(n: number) { this.p += n; }
}

interface Rec {
  top: number; left: number; bottom: number; right: number;
  channels: { id: number; len: number }[];
  blend: string; opacity: number; clip: boolean; hidden: boolean;
  name: string; section: number; // 0 layer, 1/2 folder start (top), 3 folder end marker
  maskRect?: { top: number; left: number; bottom: number; right: number };
}

export function readPsd(buf: ArrayBuffer): PsdFile {
  const r = new Reader(new Uint8Array(buf));
  if (r.str(4) !== '8BPS') throw new Error('Not a PSD file');
  const version = r.u16();
  if (version !== 1) throw new Error('PSB (large document) files are not supported. Save as a normal PSD.');
  r.skip(6);
  const channels = r.u16();
  const height = r.u32(), width = r.u32();
  const depth = r.u16(), mode = r.u16();
  if (depth !== 8) throw new Error(`This PSD is ${depth}-bit. Export it as 8-bit.`);
  if (mode !== 3) throw new Error('This PSD is not RGB. Export it in RGB colour.');
  void channels;
  r.skip(r.u32()); // colour mode data
  r.skip(r.u32()); // image resources
  const lmLen = r.u32();
  const lmEnd = r.p + lmLen;
  if (!lmLen) throw new Error('This PSD has no layers. Export it with layers kept.');
  const liLen = r.u32();
  const liEnd = r.p + liLen;
  let count = r.i16();
  count = Math.abs(count);
  const recs: Rec[] = [];
  for (let i = 0; i < count; i++) {
    const top = r.i32(), left = r.i32(), bottom = r.i32(), right = r.i32();
    const nch = r.u16();
    const chs: { id: number; len: number }[] = [];
    for (let c = 0; c < nch; c++) chs.push({ id: r.i16(), len: r.u32() });
    r.str(4); // 8BIM
    const key = r.str(4);
    const opacity = r.u8_();
    const clipping = r.u8_();
    const flags = r.u8_();
    r.skip(1);
    const extraLen = r.u32();
    const extraEnd = r.p + extraLen;
    const maskLen = r.u32();
    let maskRect: Rec['maskRect'];
    if (maskLen >= 16) { const mt = r.i32(), ml = r.i32(), mb = r.i32(), mr = r.i32(); maskRect = { top: mt, left: ml, bottom: mb, right: mr }; r.skip(maskLen - 16); }
    else r.skip(maskLen);
    r.skip(r.u32()); // blending ranges
    const nameLen = r.u8_();
    let name = decodeLatin(r.u8.subarray(r.p, r.p + nameLen));
    r.skip(nameLen);
    r.skip((4 - ((nameLen + 1) % 4)) % 4);
    let section = 0;
    while (r.p + 12 <= extraEnd) {
      const sig = r.str(4);
      if (sig !== '8BIM' && sig !== '8B64') break;
      const k = r.str(4);
      const len = r.u32();
      const start = r.p;
      if (k === 'luni') {
        const n = r.u32();
        let s = '';
        for (let j = 0; j < n; j++) s += String.fromCharCode(r.u16());
        name = s.replace(/\0+$/, '');
      } else if (k === 'lsct' || k === 'lsdk') {
        section = r.u32();
      }
      r.p = start + len + (len & 1 ? 0 : 0);
      // blocks are padded to even (some writers pad to 4); tolerate both
      if ((r.p - start) % 2) r.p++;
    }
    r.p = extraEnd;
    recs.push({ top, left, bottom, right, channels: chs, blend: BLEND[key] || 'normal', opacity: opacity / 255, clip: clipping === 1, hidden: !!(flags & 2), name, section, maskRect });
  }
  // channel image data, same order as records
  const pixels: (ImageData | undefined)[] = [];
  for (const rec of recs) {
    const w = rec.right - rec.left, h = rec.bottom - rec.top;
    let img: ImageData | undefined;
    const planes: Record<number, Uint8Array> = {};
    for (const ch of rec.channels) {
      const end = r.p + ch.len;
      if (ch.len < 2) { r.p = end; continue; }
      let cw = w, chh = h;
      if (ch.id < -1) { // layer masks use their own rectangle
        if (!rec.maskRect) { r.p = end; continue; }
        cw = rec.maskRect.right - rec.maskRect.left; chh = rec.maskRect.bottom - rec.maskRect.top;
      }
      const comp = r.u16();
      if (cw > 0 && chh > 0 && ch.id >= -1) {
        if (comp === 0) planes[ch.id] = r.u8.slice(r.p, r.p + cw * chh);
        else if (comp === 1) planes[ch.id] = unpackRle(r, cw, chh);
        else throw new Error(`Layer "${rec.name}" uses ZIP compression, which is not supported. In Clip Studio, export PSD normally (RLE).`);
      }
      r.p = end;
    }
    if (w > 0 && h > 0 && rec.section === 0) {
      img = new ImageData(w, h);
      const d = img.data, R = planes[0], G = planes[1], B = planes[2], A = planes[-1];
      for (let i = 0, n = w * h; i < n; i++) {
        d[i * 4] = R ? R[i] : 0; d[i * 4 + 1] = G ? G[i] : 0; d[i * 4 + 2] = B ? B[i] : 0; d[i * 4 + 3] = A ? A[i] : 255;
      }
    }
    pixels.push(img);
  }
  void liEnd; void lmEnd;

  // build the tree: walk from top (last record) to bottom
  const root: PsdNode[] = [];
  const stack: PsdNode[][] = [root];
  for (let i = recs.length - 1; i >= 0; i--) {
    const rec = recs[i];
    const cur = stack[stack.length - 1];
    if (rec.section === 1 || rec.section === 2) {
      const g: PsdNode = { name: rec.name, isGroup: true, children: [], left: 0, top: 0, width: 0, height: 0, opacity: rec.opacity, visible: !rec.hidden, clip: false, blend: rec.blend };
      cur.push(g);
      stack.push(g.children);
    } else if (rec.section === 3) {
      if (stack.length > 1) stack.pop();
    } else {
      cur.push({ name: rec.name, isGroup: false, children: [], left: rec.left, top: rec.top, width: rec.right - rec.left, height: rec.bottom - rec.top, opacity: rec.opacity, visible: !rec.hidden, clip: rec.clip, blend: rec.blend, pixels: pixels[i] });
    }
  }
  return { width, height, root };
}

function unpackRle(r: Reader, w: number, h: number): Uint8Array {
  const counts: number[] = [];
  for (let y = 0; y < h; y++) counts.push(r.u16());
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const end = r.p + counts[y];
    let x = y * w;
    const rowEnd = x + w;
    while (r.p < end && x < rowEnd) {
      let n = r.u8[r.p++];
      if (n < 128) { n += 1; out.set(r.u8.subarray(r.p, r.p + n), x); r.p += n; x += n; }
      else if (n > 128) { n = 257 - n; out.fill(r.u8[r.p++], x, x + n); x += n; }
    }
    r.p = end;
  }
  return out;
}

function decodeLatin(b: Uint8Array) { let s = ''; for (const c of b) s += String.fromCharCode(c); return s; }
