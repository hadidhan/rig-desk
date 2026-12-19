// Several Live2D models on one stage: the main model, extra models (collab) and items (props, like VTube Studio items).
// Items can be pinned to a model: they ride on one triangle of its mesh, so they turn, tilt and scale with the head.
import { CubismMatrix44 } from '@framework/math/cubismmatrix44';
import { DeskModel } from './model';

export interface Pin {
  host: DeskModel;
  draw: number;                 // drawable index on the host
  tri: [number, number, number]; // vertex indices
  bary: [number, number, number];
  off: { x: number; y: number }; // item centre in the triangle's frame, in units of the edge length
  rot: number;                  // item rotation minus edge angle
  s: number;                    // item scale / edge length
}
export interface SceneObj {
  id: string;
  label: string;
  kind: 'model' | 'item';
  m: DeskModel;
  x: number; y: number; s: number; rot: number; flip: boolean; // scene transform (rot in radians)
  front: boolean;              // drawn in front of the main model
  pin: Pin | null;
  zipName: string;             // name it is stored under on this device
}

/** scene transform: translate, rotate, scale (with optional flip) */
export function sceneMatrix(o: { x: number; y: number; s: number; rot: number; flip?: boolean }): CubismMatrix44 {
  const c = Math.cos(o.rot) * o.s, s = Math.sin(o.rot) * o.s, f = o.flip ? -1 : 1;
  const m = new CubismMatrix44();
  // column-major 4x4
  m.setMatrix(new Float32Array([c * f, s * f, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, o.x, o.y, 0, 1]));
  return m;
}
const ap = (a: Float32Array, x: number, y: number) => ({ x: a[0] * x + a[4] * y + a[12], y: a[1] * x + a[5] * y + a[13] });

/** model vertex -> scene point, for a model drawn with scene transform T */
export function toScene(model: DeskModel, T: CubismMatrix44, x: number, y: number) {
  const p = ap(model.modelMatrix.getArray(), x, y);
  return ap(T.getArray(), p.x, p.y);
}

function inTri(px: number, py: number, a: { x: number; y: number }, b: { x: number; y: number }, c: { x: number; y: number }): [number, number, number] | null {
  const d = (b.y - c.y) * (a.x - c.x) + (c.x - b.x) * (a.y - c.y);
  if (Math.abs(d) < 1e-12) return null;
  const l1 = ((b.y - c.y) * (px - c.x) + (c.x - b.x) * (py - c.y)) / d;
  const l2 = ((c.y - a.y) * (px - c.x) + (a.x - c.x) * (py - c.y)) / d;
  const l3 = 1 - l1 - l2;
  return l1 >= 0 && l2 >= 0 && l3 >= 0 ? [l1, l2, l3] : null;
}

/** the frontmost visible triangle of a model under a scene point (or the nearest one when none is under it) */
export function hitTriangle(model: DeskModel, T: CubismMatrix44, px: number, py: number, nearest = false) {
  const core = model.core;
  const order = core.getDrawableRenderOrders();
  const n = core.getDrawableCount();
  const ids = Array.from({ length: n }, (_, i) => i).sort((a, b) => order[b] - order[a]); // front first
  let best: { draw: number; tri: [number, number, number]; bary: [number, number, number] } | null = null, bd = Infinity;
  for (const d of ids) {
    if (!core.getDrawableDynamicFlagIsVisible(d) || core.getDrawableOpacity(d) < 0.05) continue;
    const v = core.getDrawableVertices(d), idx = core.getDrawableVertexIndices(d);
    for (let k = 0; k + 2 < idx.length; k += 3) {
      const i0 = idx[k], i1 = idx[k + 1], i2 = idx[k + 2];
      const a = toScene(model, T, v[i0 * 2], v[i0 * 2 + 1]), b = toScene(model, T, v[i1 * 2], v[i1 * 2 + 1]), c = toScene(model, T, v[i2 * 2], v[i2 * 2 + 1]);
      const bc = inTri(px, py, a, b, c);
      if (bc) return { draw: d, tri: [i0, i1, i2] as [number, number, number], bary: bc };
      if (nearest) {
        const cx = (a.x + b.x + c.x) / 3, cy = (a.y + b.y + c.y) / 3, dd = (cx - px) ** 2 + (cy - py) ** 2;
        if (dd < bd && Math.hypot(b.x - a.x, b.y - a.y) > 1e-4) { bd = dd; best = { draw: d, tri: [i0, i1, i2], bary: [1 / 3, 1 / 3, 1 / 3] }; }
      }
    }
  }
  return best;
}

/** where a pinned triangle is now: anchor point, edge angle and edge length (scene space) */
export function triFrame(host: DeskModel, hostT: CubismMatrix44, draw: number, tri: [number, number, number], bary: [number, number, number]) {
  const v = host.core.getDrawableVertices(draw);
  const p = tri.map((i) => toScene(host, hostT, v[i * 2], v[i * 2 + 1]));
  const A = { x: p[0].x * bary[0] + p[1].x * bary[1] + p[2].x * bary[2], y: p[0].y * bary[0] + p[1].y * bary[1] + p[2].y * bary[2] };
  const ex = p[1].x - p[0].x, ey = p[1].y - p[0].y;
  return { A, ang: Math.atan2(ey, ex), len: Math.max(1e-6, Math.hypot(ex, ey)) };
}

/** pin an object to whatever part of the host lies under its centre */
export function makePin(o: SceneObj, host: DeskModel, hostT: CubismMatrix44): Pin | null {
  const hit = hitTriangle(host, hostT, o.x, o.y, true);
  if (!hit) return null;
  const f = triFrame(host, hostT, hit.draw, hit.tri, hit.bary);
  const dx = o.x - f.A.x, dy = o.y - f.A.y, c = Math.cos(-f.ang), s = Math.sin(-f.ang);
  return { host, draw: hit.draw, tri: hit.tri, bary: hit.bary, off: { x: (dx * c - dy * s) / f.len, y: (dx * s + dy * c) / f.len }, rot: o.rot - f.ang, s: o.s / f.len };
}
/** move a pinned object with its triangle */
export function followPin(o: SceneObj, hostT: CubismMatrix44) {
  const p = o.pin!;
  const f = triFrame(p.host, hostT, p.draw, p.tri, p.bary);
  const c = Math.cos(f.ang), s = Math.sin(f.ang);
  o.x = f.A.x + (p.off.x * c - p.off.y * s) * f.len;
  o.y = f.A.y + (p.off.x * s + p.off.y * c) * f.len;
  o.rot = f.ang + p.rot;
  o.s = p.s * f.len;
}

/** is a scene point on a visible part of this model? */
export function hitsModel(model: DeskModel, T: CubismMatrix44, px: number, py: number) { return !!hitTriangle(model, T, px, py); }
