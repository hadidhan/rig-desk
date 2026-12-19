// Godot 4 binary Variant format (FileAccess.store_var / get_var), as used by PNGTuber Remix .pngRemix files.
// Values keep their exact type and header, so a file read and written again is byte-identical.

export const T = {
  NIL: 0, BOOL: 1, INT: 2, FLOAT: 3, STRING: 4, VECTOR2: 5, VECTOR2I: 6, RECT2: 7, RECT2I: 8, VECTOR3: 9, VECTOR3I: 10,
  TRANSFORM2D: 11, VECTOR4: 12, VECTOR4I: 13, PLANE: 14, QUATERNION: 15, AABB: 16, BASIS: 17, TRANSFORM3D: 18,
  PROJECTION: 19, COLOR: 20, STRING_NAME: 21, NODE_PATH: 22, RID: 23, OBJECT: 24, CALLABLE: 25, SIGNAL: 26,
  DICTIONARY: 27, ARRAY: 28, PACKED_BYTE_ARRAY: 29, PACKED_INT32_ARRAY: 30, PACKED_INT64_ARRAY: 31,
  PACKED_FLOAT32_ARRAY: 32, PACKED_FLOAT64_ARRAY: 33, PACKED_STRING_ARRAY: 34, PACKED_VECTOR2_ARRAY: 35,
  PACKED_VECTOR3_ARRAY: 36, PACKED_COLOR_ARRAY: 37, PACKED_VECTOR4_ARRAY: 38,
} as const;
const FLAG64 = 1 << 16;
// how many real numbers a fixed-size math type holds (float32, or float64 with FLAG64)
const REALS: Record<number, number> = { 5: 2, 7: 4, 9: 3, 11: 6, 12: 4, 14: 4, 15: 4, 16: 6, 17: 9, 18: 12, 19: 16 };
const INTS: Record<number, number> = { 6: 2, 8: 4, 10: 3, 13: 4 };

/** a decoded value: type, raw header (keeps flags) and the data */
export interface GV { t: number; h: number; v: any; extra?: any }
export interface GObject { cls: string; props: [string, GV][] }
export type GDict = [GV, GV][];

class Reader {
  o = 0; dv: DataView; td = new TextDecoder();
  constructor(public b: Uint8Array) { this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength); }
  u32() { const v = this.dv.getUint32(this.o, true); this.o += 4; return v; }
  i32() { const v = this.dv.getInt32(this.o, true); this.o += 4; return v; }
  i64() { const v = this.dv.getBigInt64(this.o, true); this.o += 8; return v; }
  f32() { const v = this.dv.getFloat32(this.o, true); this.o += 4; return v; }
  f64() { const v = this.dv.getFloat64(this.o, true); this.o += 8; return v; }
  str() { const n = this.u32(); const s = this.td.decode(this.b.subarray(this.o, this.o + n)); this.o += n + ((4 - (n % 4)) % 4); return s; }
}
class Writer {
  b = new Uint8Array(1 << 16); o = 0; te = new TextEncoder();
  need(n: number) { if (this.o + n <= this.b.length) return; let s = this.b.length * 2; while (s < this.o + n) s *= 2; const nb = new Uint8Array(s); nb.set(this.b); this.b = nb; }
  get dv() { return new DataView(this.b.buffer); }
  u32(v: number) { this.need(4); this.dv.setUint32(this.o, v >>> 0, true); this.o += 4; }
  i32(v: number) { this.need(4); this.dv.setInt32(this.o, v, true); this.o += 4; }
  i64(v: bigint) { this.need(8); this.dv.setBigInt64(this.o, v, true); this.o += 8; }
  f32(v: number) { this.need(4); this.dv.setFloat32(this.o, v, true); this.o += 4; }
  f64(v: number) { this.need(8); this.dv.setFloat64(this.o, v, true); this.o += 8; }
  bytes(a: Uint8Array) { this.need(a.length + 3); this.b.set(a, this.o); this.o += a.length; }
  pad(n: number) { const p = (4 - (n % 4)) % 4; this.need(p); for (let i = 0; i < p; i++) this.b[this.o++] = 0; }
  str(s: string) { const a = this.te.encode(s); this.u32(a.length); this.bytes(a); this.pad(a.length); }
  out() { return this.b.slice(0, this.o); }
}

function readTypeInfo(r: Reader, kind: number) {
  // typed array / dictionary element type: 1 builtin type, 2 class name, 3 script path
  if (kind === 1) return { k: 1, v: r.u32() };
  if (kind === 2 || kind === 3) return { k: kind, v: r.str() };
  return null;
}
function writeTypeInfo(w: Writer, ti: { k: number; v: any } | null) {
  if (!ti) return;
  if (ti.k === 1) w.u32(ti.v); else w.str(ti.v);
}

function dec(r: Reader): GV {
  const h = r.u32(), t = h & 0xff, f64 = (h & FLAG64) !== 0;
  const real = () => (f64 ? r.f64() : r.f32());
  switch (t) {
    case T.NIL: return { t, h, v: null };
    case T.BOOL: return { t, h, v: r.u32() !== 0 };
    case T.INT: return { t, h, v: f64 ? Number(r.i64()) : r.i32() };
    case T.FLOAT: return { t, h, v: real() };
    case T.STRING: case T.STRING_NAME: return { t, h, v: r.str() };
    case T.COLOR: return { t, h, v: [r.f32(), r.f32(), r.f32(), r.f32()] };
    case T.NODE_PATH: {
      const n = r.u32();
      if (!(n & 0x80000000)) throw new Error('old NodePath format');
      const names = n & 0x7fffffff, subs = r.u32(), flags = r.u32();
      const parts: string[] = []; for (let i = 0; i < names + subs; i++) parts.push(r.str());
      return { t, h, v: { names, subs, flags, parts } };
    }
    case T.RID: return { t, h, v: r.i64() };
    case T.OBJECT: {
      if (h & FLAG64) return { t, h, v: { id: r.i64() } }; // object stored as an id
      const cls = r.str();
      if (!cls) return { t, h, v: null };
      const n = r.u32(); const props: [string, GV][] = [];
      for (let i = 0; i < n; i++) { const k = r.str(); props.push([k, dec(r)]); }
      return { t, h, v: { cls, props } as GObject };
    }
    case T.CALLABLE: case T.SIGNAL: return { t, h, v: null };
    case T.DICTIONARY: {
      const kt = readTypeInfo(r, (h >> 16) & 3), vt = readTypeInfo(r, (h >> 18) & 3);
      const raw = r.u32(), n = raw & 0x7fffffff;
      const d: GDict = []; for (let i = 0; i < n; i++) { const k = dec(r); d.push([k, dec(r)]); }
      return { t, h, v: d, extra: { kt, vt, shared: raw & 0x80000000 } };
    }
    case T.ARRAY: {
      const et = readTypeInfo(r, (h >> 16) & 3);
      const raw = r.u32(), n = raw & 0x7fffffff;
      const a: GV[] = []; for (let i = 0; i < n; i++) a.push(dec(r));
      return { t, h, v: a, extra: { et, shared: raw & 0x80000000 } };
    }
    case T.PACKED_BYTE_ARRAY: { const n = r.u32(); const v = r.b.slice(r.o, r.o + n); r.o += n + ((4 - (n % 4)) % 4); return { t, h, v }; }
    case T.PACKED_INT32_ARRAY: { const n = r.u32(); const v: number[] = []; for (let i = 0; i < n; i++) v.push(r.i32()); return { t, h, v }; }
    case T.PACKED_INT64_ARRAY: { const n = r.u32(); const v: bigint[] = []; for (let i = 0; i < n; i++) v.push(r.i64()); return { t, h, v }; }
    case T.PACKED_FLOAT32_ARRAY: { const n = r.u32(); const v: number[] = []; for (let i = 0; i < n; i++) v.push(r.f32()); return { t, h, v }; }
    case T.PACKED_FLOAT64_ARRAY: { const n = r.u32(); const v: number[] = []; for (let i = 0; i < n; i++) v.push(r.f64()); return { t, h, v }; }
    case T.PACKED_STRING_ARRAY: { const n = r.u32(); const v: string[] = []; for (let i = 0; i < n; i++) v.push(r.str()); return { t, h, v }; }
    case T.PACKED_VECTOR2_ARRAY: case T.PACKED_VECTOR3_ARRAY: case T.PACKED_COLOR_ARRAY: case T.PACKED_VECTOR4_ARRAY: {
      const k = t === T.PACKED_VECTOR2_ARRAY ? 2 : t === T.PACKED_VECTOR3_ARRAY ? 3 : 4;
      const col = t === T.PACKED_COLOR_ARRAY;
      const n = r.u32(); const v: number[] = [];
      for (let i = 0; i < n * k; i++) v.push(col ? r.f32() : real());
      return { t, h, v };
    }
  }
  if (REALS[t]) { const v: number[] = []; for (let i = 0; i < REALS[t]; i++) v.push(real()); return { t, h, v }; }
  if (INTS[t]) { const v: number[] = []; for (let i = 0; i < INTS[t]; i++) v.push(r.i32()); return { t, h, v }; }
  throw new Error(`Unknown Godot value type ${t} at byte ${r.o - 4}`);
}

function enc(w: Writer, g: GV) {
  const { t, h, v } = g, f64 = (h & FLAG64) !== 0;
  const real = (x: number) => (f64 ? w.f64(x) : w.f32(x));
  w.u32(h);
  switch (t) {
    case T.NIL: case T.CALLABLE: case T.SIGNAL: return;
    case T.BOOL: w.u32(v ? 1 : 0); return;
    case T.INT: if (f64) w.i64(BigInt(Math.round(v))); else w.i32(v | 0); return;
    case T.FLOAT: real(v); return;
    case T.STRING: case T.STRING_NAME: w.str(v); return;
    case T.COLOR: for (const x of v) w.f32(x); return;
    case T.NODE_PATH: w.u32(v.names | 0x80000000); w.u32(v.subs); w.u32(v.flags); for (const s of v.parts) w.str(s); return;
    case T.RID: w.i64(v); return;
    case T.OBJECT:
      if (h & FLAG64) { w.i64(v.id); return; }
      if (!v) { w.u32(0); return; }
      w.str(v.cls); w.u32(v.props.length); for (const [k, x] of v.props) { w.str(k); enc(w, x); }
      return;
    case T.DICTIONARY:
      writeTypeInfo(w, g.extra?.kt ?? null); writeTypeInfo(w, g.extra?.vt ?? null);
      w.u32((v.length | (g.extra?.shared || 0)) >>> 0);
      for (const [k, x] of v as GDict) { enc(w, k); enc(w, x); }
      return;
    case T.ARRAY:
      writeTypeInfo(w, g.extra?.et ?? null);
      w.u32((v.length | (g.extra?.shared || 0)) >>> 0);
      for (const x of v) enc(w, x);
      return;
    case T.PACKED_BYTE_ARRAY: w.u32(v.length); w.bytes(v); w.pad(v.length); return;
    case T.PACKED_INT32_ARRAY: w.u32(v.length); for (const x of v) w.i32(x); return;
    case T.PACKED_INT64_ARRAY: w.u32(v.length); for (const x of v) w.i64(x); return;
    case T.PACKED_FLOAT32_ARRAY: w.u32(v.length); for (const x of v) w.f32(x); return;
    case T.PACKED_FLOAT64_ARRAY: w.u32(v.length); for (const x of v) w.f64(x); return;
    case T.PACKED_STRING_ARRAY: w.u32(v.length); for (const x of v) w.str(x); return;
    case T.PACKED_VECTOR2_ARRAY: case T.PACKED_VECTOR3_ARRAY: case T.PACKED_COLOR_ARRAY: case T.PACKED_VECTOR4_ARRAY: {
      const k = t === T.PACKED_VECTOR2_ARRAY ? 2 : t === T.PACKED_VECTOR3_ARRAY ? 3 : 4;
      w.u32(v.length / k); for (const x of v) (t === T.PACKED_COLOR_ARRAY ? w.f32(x) : real(x));
      return;
    }
  }
  if (REALS[t]) { for (const x of v) real(x); return; }
  if (INTS[t]) { for (const x of v) w.i32(x); return; }
  throw new Error(`Can't write Godot value type ${t}`);
}

/** read a file written by FileAccess.store_var (4-byte length, then the value) */
export function readVarFile(b: Uint8Array): GV {
  const r = new Reader(b);
  const len = r.u32();
  const v = dec(r);
  if (r.o !== 4 + len) throw new Error(`Godot data length mismatch (${r.o - 4} of ${len})`);
  return v;
}
export function writeVarFile(g: GV): Uint8Array {
  const w = new Writer();
  w.u32(0);
  enc(w, g);
  const out = w.out();
  new DataView(out.buffer).setUint32(0, out.length - 4, true);
  return out;
}

// ----- helpers to work with decoded dictionaries -----
export function dget(d: GV | undefined | null, key: string): GV | undefined {
  if (!d || d.t !== T.DICTIONARY) return undefined;
  for (const [k, v] of d.v as GDict) if ((k.t === T.STRING || k.t === T.STRING_NAME) && k.v === key) return v;
  return undefined;
}
/** plain JS view of a value (for reading; numbers, strings, arrays, objects) */
export function plain(g: GV | undefined): any {
  if (!g) return undefined;
  switch (g.t) {
    case T.DICTIONARY: { const o: any = {}; for (const [k, v] of g.v as GDict) o[String(plain(k))] = plain(v); return o; }
    case T.ARRAY: return (g.v as GV[]).map(plain);
    case T.OBJECT: return g.v ? { __class: g.v.cls ?? 'id', ...(g.v.props ? Object.fromEntries(g.v.props.map(([k, x]: [string, GV]) => [k, plain(x)])) : {}) } : null;
    default: return g.v;
  }
}
/** change a number/bool/vector in place, keeping its Godot type */
export function dset(d: GV, key: string, value: any) {
  const cur = dget(d, key);
  if (cur) { cur.v = value; return; }
  // new key: guess a sensible type
  const t = typeof value === 'boolean' ? T.BOOL : typeof value === 'number' ? (Number.isInteger(value) ? T.INT : T.FLOAT) : typeof value === 'string' ? T.STRING : Array.isArray(value) && value.length === 2 ? T.VECTOR2 : T.NIL;
  (d.v as GDict).push([{ t: T.STRING, h: T.STRING, v: key }, { t, h: t, v: value }]);
}
