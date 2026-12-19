// Animated WebP muxer. Each frame is encoded by the browser (canvas.toBlob 'image/webp'),
// then the still-image chunks are wrapped into ANMF frames.

export function canEncodeWebP(): boolean {
  const c = document.createElement('canvas');
  c.width = c.height = 2;
  return c.toDataURL('image/webp').startsWith('data:image/webp');
}

interface Frame { chunks: Uint8Array; alpha: boolean; duration: number; }

const fourcc = (u8: Uint8Array, o: number) => String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);

export class WebPAnimator {
  frames: Frame[] = [];
  constructor(public width: number, public height: number, public loop = 0, public bgTransparent = true) {}

  /** webp: the bytes of a still WebP the same size as the animation */
  addFrame(webp: Uint8Array, durationMs: number) {
    if (fourcc(webp, 0) !== 'RIFF' || fourcc(webp, 8) !== 'WEBP') throw new Error('Not a WebP frame');
    const keep: Uint8Array[] = [];
    let alpha = false;
    let p = 12;
    while (p + 8 <= webp.length) {
      const id = fourcc(webp, p);
      const size = webp[p + 4] | (webp[p + 5] << 8) | (webp[p + 6] << 16) | (webp[p + 7] << 24);
      const total = 8 + size + (size & 1);
      if (id === 'ALPH' || id === 'VP8 ' || id === 'VP8L') {
        keep.push(webp.subarray(p, p + total));
        if (id === 'ALPH') alpha = true;
        if (id === 'VP8L') alpha = alpha || ((webp[p + 8 + 4] >> 4) & 1) === 1;
      }
      p += total;
    }
    const len = keep.reduce((s, c) => s + c.length, 0);
    const chunks = new Uint8Array(len);
    let o = 0; for (const c of keep) { chunks.set(c, o); o += c.length; }
    this.frames.push({ chunks, alpha, duration: Math.max(1, Math.round(durationMs)) });
  }

  finish(): Blob {
    const w = this.width, h = this.height;
    const anyAlpha = this.frames.some((f) => f.alpha);
    const parts: Uint8Array[] = [];
    const vp8x = new Uint8Array(18);
    vp8x.set([0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0]);
    vp8x[8] = 0x02 | (anyAlpha ? 0x10 : 0);
    put24(vp8x, 12, w - 1); put24(vp8x, 15, h - 1);
    parts.push(vp8x);
    const anim = new Uint8Array(14);
    anim.set([0x41, 0x4e, 0x49, 0x4d, 6, 0, 0, 0]);
    // background colour (BGRA) – transparent; loop count
    anim[14 - 2] = this.loop & 255; anim[14 - 1] = this.loop >> 8;
    parts.push(anim);
    for (const f of this.frames) {
      const payload = 16 + f.chunks.length;
      const hdr = new Uint8Array(24);
      hdr.set([0x41, 0x4e, 0x4d, 0x46]);
      put32(hdr, 4, payload);
      put24(hdr, 8, 0); put24(hdr, 11, 0);
      put24(hdr, 14, w - 1); put24(hdr, 17, h - 1);
      put24(hdr, 20, f.duration);
      // bit1: do not blend, bit0: dispose to background — every frame is a full picture
      hdr[23] = 0x03;
      parts.push(hdr, f.chunks);
      if (payload & 1) parts.push(new Uint8Array(1));
    }
    const body = parts.reduce((s, c) => s + c.length, 0);
    const riff = new Uint8Array(12);
    riff.set([0x52, 0x49, 0x46, 0x46]); put32(riff, 4, body + 4); riff.set([0x57, 0x45, 0x42, 0x50], 8);
    return new Blob([riff, ...parts] as BlobPart[], { type: 'image/webp' });
  }
}

function put24(u8: Uint8Array, o: number, v: number) { u8[o] = v & 255; u8[o + 1] = (v >> 8) & 255; u8[o + 2] = (v >> 16) & 255; }
function put32(u8: Uint8Array, o: number, v: number) { u8[o] = v & 255; u8[o + 1] = (v >> 8) & 255; u8[o + 2] = (v >> 16) & 255; u8[o + 3] = (v >>> 24) & 255; }
