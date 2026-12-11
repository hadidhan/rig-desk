// H.264 MP4 writer: WebCodecs VideoEncoder + a small ISO-BMFF muxer (single track, single chunk).

export function canEncodeMp4(): boolean {
  return typeof (globalThis as any).VideoEncoder === 'function';
}

const CODECS = ['avc1.640028', 'avc1.4d0028', 'avc1.42e028', 'avc1.42e01f'];

export class Mp4Writer {
  private enc: VideoEncoder;
  private samples: { data: Uint8Array; key: boolean }[] = [];
  private avcC: Uint8Array | null = null;
  private error: Error | null = null;
  private n = 0;
  readonly timescale = 90000;

  private constructor(public width: number, public height: number, public fps: number) {}

  static async create(width: number, height: number, fps: number, bitrate: number): Promise<Mp4Writer> {
    const w = new Mp4Writer(width, height, fps);
    let config: VideoEncoderConfig | null = null;
    for (const codec of CODECS) {
      const c: VideoEncoderConfig = { codec, width, height, bitrate, framerate: fps, avc: { format: 'avc' } as any, latencyMode: 'quality' };
      try {
        const s = await VideoEncoder.isConfigSupported(c);
        if (s.supported) { config = c; break; }
      } catch { /* try next */ }
    }
    if (!config) throw new Error('This browser cannot encode H.264 at this size');
    w.enc = new VideoEncoder({
      output: (chunk, meta) => {
        const d = new Uint8Array(chunk.byteLength);
        chunk.copyTo(d);
        w.samples.push({ data: d, key: chunk.type === 'key' });
        const desc = meta?.decoderConfig?.description;
        if (desc && !w.avcC) w.avcC = new Uint8Array(desc instanceof ArrayBuffer ? desc : (desc as any).buffer.slice((desc as any).byteOffset, (desc as any).byteOffset + (desc as any).byteLength));
      },
      error: (e) => { w.error = e as Error; },
    });
    w.enc.configure(config);
    return w;
  }

  async addFrame(canvas: HTMLCanvasElement | OffscreenCanvas) {
    if (this.error) throw this.error;
    const frame = new VideoFrame(canvas as any, { timestamp: Math.round((this.n * 1e6) / this.fps), duration: Math.round(1e6 / this.fps) });
    this.enc.encode(frame, { keyFrame: this.n % Math.max(1, Math.round(this.fps * 2)) === 0 });
    frame.close();
    this.n++;
    if (this.enc.encodeQueueSize > 8) await new Promise((r) => setTimeout(r, 0));
  }

  async finish(): Promise<Blob> {
    await this.enc.flush();
    this.enc.close();
    if (this.error) throw this.error;
    if (!this.avcC) throw new Error('Encoder gave no H.264 configuration');
    return mux(this.samples, this.avcC, this.width, this.height, this.timescale, Math.round(this.timescale / this.fps));
  }
}

class W {
  parts: number[] = [];
  u8(...v: number[]) { this.parts.push(...v.map((x) => x & 255)); }
  u16(v: number) { this.u8(v >> 8, v); }
  u32(v: number) { this.u8(v >>> 24, v >>> 16, v >>> 8, v); }
  str(s: string) { for (const c of s) this.u8(c.charCodeAt(0)); }
  bytes(b: Uint8Array) { for (const x of b) this.parts.push(x); }
  zero(n: number) { for (let i = 0; i < n; i++) this.parts.push(0); }
}

function box(type: string, body: (w: W) => void): Uint8Array {
  const w = new W();
  body(w);
  const out = new Uint8Array(8 + w.parts.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(w.parts, 8);
  return out;
}

const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];

function mux(samples: { data: Uint8Array; key: boolean }[], avcC: Uint8Array, width: number, height: number, timescale: number, delta: number): Blob {
  const n = samples.length;
  const durMedia = n * delta;
  const durMovie = Math.round((durMedia / timescale) * 1000);
  const ftyp = box('ftyp', (w) => { w.str('isom'); w.u32(512); w.str('isom'); w.str('iso2'); w.str('avc1'); w.str('mp41'); });
  const mdatSize = 8 + samples.reduce((s, x) => s + x.data.length, 0);
  const dataOffset = ftyp.length + 8;

  const stsd = box('stsd', (w) => {
    w.u32(0); w.u32(1);
    w.bytes(box('avc1', (a) => {
      a.zero(6); a.u16(1); a.zero(16); a.u16(width); a.u16(height);
      a.u32(0x00480000); a.u32(0x00480000); a.u32(0); a.u16(1);
      a.zero(32); a.u16(0x18); a.u16(0xffff);
      a.bytes(box('avcC', (c) => c.bytes(avcC)));
    }));
  });
  const stts = box('stts', (w) => { w.u32(0); w.u32(1); w.u32(n); w.u32(delta); });
  const keys = samples.map((s, i) => (s.key ? i + 1 : 0)).filter(Boolean);
  const stss = box('stss', (w) => { w.u32(0); w.u32(keys.length); keys.forEach((k) => w.u32(k)); });
  const stsc = box('stsc', (w) => { w.u32(0); w.u32(1); w.u32(1); w.u32(n); w.u32(1); });
  const stsz = box('stsz', (w) => { w.u32(0); w.u32(0); w.u32(n); samples.forEach((s) => w.u32(s.data.length)); });
  const stco = box('stco', (w) => { w.u32(0); w.u32(1); w.u32(dataOffset); });
  const stbl = box('stbl', (w) => { [stsd, stts, stss, stsc, stsz, stco].forEach((b) => w.bytes(b)); });
  const vmhd = box('vmhd', (w) => { w.u32(1); w.zero(8); });
  const dinf = box('dinf', (w) => w.bytes(box('dref', (d) => { d.u32(0); d.u32(1); d.bytes(box('url ', (u) => u.u32(1))); })));
  const minf = box('minf', (w) => { w.bytes(vmhd); w.bytes(dinf); w.bytes(stbl); });
  const mdhd = box('mdhd', (w) => { w.u32(0); w.u32(0); w.u32(0); w.u32(timescale); w.u32(durMedia); w.u16(0x55c4); w.u16(0); });
  const hdlr = box('hdlr', (w) => { w.u32(0); w.u32(0); w.str('vide'); w.zero(12); w.str('VideoHandler'); w.u8(0); });
  const mdia = box('mdia', (w) => { w.bytes(mdhd); w.bytes(hdlr); w.bytes(minf); });
  const tkhd = box('tkhd', (w) => {
    w.u32(3); w.u32(0); w.u32(0); w.u32(1); w.u32(0); w.u32(durMovie); w.zero(8);
    w.u16(0); w.u16(0); w.u16(0); w.u16(0); MATRIX.forEach((m) => w.u32(m)); w.u32(width << 16); w.u32(height << 16);
  });
  const trak = box('trak', (w) => { w.bytes(tkhd); w.bytes(mdia); });
  const mvhd = box('mvhd', (w) => {
    w.u32(0); w.u32(0); w.u32(0); w.u32(1000); w.u32(durMovie); w.u32(0x00010000); w.u16(0x0100); w.zero(10);
    MATRIX.forEach((m) => w.u32(m)); w.zero(24); w.u32(2);
  });
  const moov = box('moov', (w) => { w.bytes(mvhd); w.bytes(trak); });
  const mdatHead = new Uint8Array(8);
  new DataView(mdatHead.buffer).setUint32(0, mdatSize);
  mdatHead.set([0x6d, 0x64, 0x61, 0x74], 4);
  return new Blob([ftyp, mdatHead, ...samples.map((s) => s.data), moov] as BlobPart[], { type: 'video/mp4' });
}
