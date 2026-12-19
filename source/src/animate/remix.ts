// Open and save PNGTuber Remix (.pngRemix) files.
// Opening turns the sprites of state 1 into Rig Desk layers; saving starts from the original file and changes
// only what Rig Desk can edit, so everything else (other states, hotkeys, meshes, throwables, settings) stays as it was.
import { GV, GDict, T, dget, dset, plain, readVarFile, writeVarFile } from './godot';
import { Layer, Project, defaultMovement } from './rig';

const EPS = 1e-3;
const num = (g: GV | undefined, d = 0) => (g && typeof g.v === 'number' ? g.v : d);
const vec = (g: GV | undefined, d: [number, number] = [0, 0]): [number, number] => (g && Array.isArray(g.v) ? [g.v[0], g.v[1]] : d);

export function isRemixFile(name: string) { return /\.pngremix$/i.test(name); }

export async function remixToProject(bytes: Uint8Array, fileName: string): Promise<{ p: Project; files: Record<string, Blob>; skipped: string[] }> {
  const root = readVarFile(bytes);
  const version = String(plain(dget(root, 'version')) ?? '?');
  const sprites = (dget(root, 'sprites_array')?.v || []) as GV[];
  const images = (dget(root, 'image_manager_data')?.v || []) as GV[];
  // images by id → PNG blob + size
  const imgs = new Map<number, { blob: Blob; w: number; h: number }>();
  for (const im of images) {
    const id = num(dget(im, 'id')); const png = dget(im, 'runtime_texture');
    if (!png || png.t !== T.PACKED_BYTE_ARRAY || !png.v.length || imgs.has(id)) continue;
    // size straight from the PNG header (IHDR), no decoding needed
    const b8: Uint8Array = png.v;
    if (b8.length < 24 || b8[1] !== 0x50 || b8[2] !== 0x4e) continue;
    const dv = new DataView(b8.buffer, b8.byteOffset, b8.byteLength);
    imgs.set(id, { blob: new Blob([b8 as BlobPart], { type: 'image/png' }), w: dv.getUint32(16), h: dv.getUint32(20) });
  }
  const skipped = new Set<string>();
  const byId = new Map<number, GV>();
  for (const s of sprites) byId.set(num(dget(s, 'sprite_id')), s);
  const layers: Layer[] = [];
  const files: Record<string, Blob> = {};
  const P = new Map<number, { x: number; y: number; ox: number; oy: number }>(); // anchor (node origin) and sprite centre offset
  // parents first, so a child can find its parent's anchor
  const order: GV[] = [];
  const seen = new Set<number>();
  const visit = (s: GV, guard = 0) => {
    const id = num(dget(s, 'sprite_id'));
    if (seen.has(id) || guard > 60) return;
    const pid = num(dget(s, 'parent_id'));
    const par = pid ? byId.get(pid) : undefined;
    if (par && !seen.has(pid)) visit(par, guard + 1);
    seen.add(id); order.push(s);
  };
  sprites.forEach((s) => visit(s));
  for (const s of order) {
    const kind = String(dget(s, 'sprite_type')?.v ?? 'Sprite2D');
    if (kind === 'Comment') { skipped.add('comment blocks'); continue; }
    if (kind === 'Mesh') skipped.add('mesh deform (shown as a flat image)');
    if (kind === 'WiggleApp') skipped.add('wiggle appendages (shown as a still image)');
    const st = (dget(s, 'states')?.v as GV[] | undefined)?.[0];
    if (!st || st.t !== T.DICTIONARY) continue;
    const sid = num(dget(s, 'sprite_id')), pid = num(dget(s, 'parent_id'));
    const folder = !!dget(st, 'folder')?.v;
    const pos = vec(dget(st, 'position')), off = vec(dget(st, 'offset'));
    const parP = pid ? P.get(pid) : undefined;
    const ax = parP ? parP.x + parP.ox + pos[0] : pos[0], ay = parP ? parP.y + parP.oy + pos[1] : pos[1];
    P.set(sid, { x: ax, y: ay, ox: off[0], oy: off[1] });
    const imgId = num(dget(s, 'image_id'));
    const im = folder ? undefined : imgs.get(imgId);
    const hN = Math.max(1, num(dget(st, 'hframes'), 1)), vN = Math.max(1, num(dget(st, 'vframes'), 1));
    const lipsync = !!dget(st, 'advanced_lipsync')?.v;
    const sheet = lipsync ? { h: 6, v: 1, fps: 10, lipsync: true } : hN * vN > 1 ? { h: hN, v: vN, fps: num(dget(st, 'animation_speed'), 1), lipsync: false } : undefined;
    const w = im ? im.w / (sheet?.h || 1) : 0, h = im ? im.h / (sheet?.v || 1) : 0;
    const sc = vec(dget(st, 'scale'), [1, 1]);
    const id = `r${sid}`;
    const l: Layer = {
      id, name: String(dget(s, 'sprite_name')?.v ?? 'sprite'), parent: pid && byId.has(pid) ? `r${pid}` : null,
      isGroup: folder || !im, kind: folder || !im ? 'folder' : 'image',
      x: ax + off[0] - w / 2, y: ay + off[1] - h / 2, w, h,
      opacity: (dget(st, 'colored')?.v?.[3] ?? 1) as number, visible: dget(st, 'visible')?.v !== false, clip: false,
      blend: blendIn(String(dget(st, 'blend_mode')?.v ?? 'Normal')),
      pivot: { x: ax, y: ay }, depth: 0, behaviors: [],
      base: { x: 0, y: 0, rot: (num(dget(st, 'rotation')) * 180) / Math.PI, sx: sc[0], sy: sc[1] },
      mv: defaultMovement(), z: num(dget(st, 'z_index')),
      collapsed: !!dget(s, 'is_collapsed')?.v,
      remix: { sid, img: imgId, kind, off: { x: off[0], y: off[1] }, rdrag: num(dget(st, 'rdragStr')), blend: String(dget(st, 'blend_mode')?.v ?? 'Normal') },
    };
    const clip = num(dget(st, 'clip'));
    if (clip) { l.clipChildren = true; if (clip === 1) l.clipOnly = true; }
    if (sheet) l.sheet = sheet;
    const m = l.mv!;
    m.xAmp = num(dget(st, 'xAmp')); m.xFreq = num(dget(st, 'xFrq')); m.yAmp = num(dget(st, 'yAmp')); m.yFreq = num(dget(st, 'yFrq'));
    m.rotDeg = num(dget(st, 'rot_degree')); m.rotFreq = num(dget(st, 'rot_frq'));
    m.rotMin = num(dget(st, 'rLimitMin'), -180); m.rotMax = num(dget(st, 'rLimitMax'), 180);
    m.autoRot = !!dget(st, 'should_rotate')?.v; m.rotSpeed = num(dget(st, 'should_rot_speed'), 0.01);
    m.drag = num(dget(st, 'dragSpeed')); m.stretch = num(dget(st, 'stretchAmount'));
    if (dget(st, 'should_blink')?.v) l.behaviors.push({ type: 'blink', amp: 1, cycles: 1, phase: 0, role: dget(st, 'open_eyes')?.v === false ? 'closed' : 'open' } as any);
    if (dget(st, 'should_talk')?.v) l.speak = dget(st, 'open_mouth')?.v ? 'open' : 'closed';
    if (dget(s, 'is_asset')?.v) l.toggle = !!dget(s, 'was_active_before')?.v;
    const fx0 = num(dget(st, 'pos_x_min')), fx1 = num(dget(st, 'pos_x_max')), fy0 = num(dget(st, 'pos_y_min')), fy1 = num(dget(st, 'pos_y_max')), fr0 = num(dget(st, 'rot_min')), fr1 = num(dget(st, 'rot_max'));
    if (fx0 || fx1 || fy0 || fy1 || fr0 || fr1) l.follow = { x0: fx0, x1: fx1, y0: fy0, y1: fy1, r0: fr0, r1: fr1 };
    if (l.remix!.rdrag) l.physics = { on: true, stiffness: 60, damping: 6, inertia: Math.max(-5, Math.min(5, l.remix!.rdrag * 0.25)), gravity: 0, limit: Math.min(180, Math.max(Math.abs(m.rotMin), Math.abs(m.rotMax))) };
    if (im) files[id] = im.blob;
    layers.push(l);
  }
  // keep Remix's own sibling order (sprites_array order)
  const rank = new Map(sprites.map((s, i) => [`r${num(dget(s, 'sprite_id'))}`, i]));
  layers.sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
  // canvas: bounds of every image, with a margin; shift everything so it starts at the margin
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const l of layers) if (!l.isGroup) { x0 = Math.min(x0, l.x); y0 = Math.min(y0, l.y); x1 = Math.max(x1, l.x + l.w); y1 = Math.max(y1, l.y + l.h); }
  if (!isFinite(x0)) { x0 = -400; y0 = -400; x1 = 400; y1 = 400; }
  const M = 60, dx = M - x0, dy = M - y0;
  for (const l of layers) { l.x += dx; l.y += dy; l.pivot.x += dx; l.pivot.y += dy; }
  const p: Project = {
    version: 1, name: fileName.replace(/\.pngremix$/i, ''), width: Math.ceil(x1 - x0 + 2 * M), height: Math.ceil(y1 - y0 + 2 * M),
    loop: 10, blinks: [0.35, 0.8], lookMode: 'wander', lookAmount: 1.5, template: 'none', layers,
    remix: { dx, dy, file: fileName }, talking: false,
  };
  (p as any).remixVersion = version;
  return { p, files, skipped: [...skipped] };
}
function blendIn(b: string): string {
  const k = b.toLowerCase();
  return k === 'multiply' ? 'multiply' : k === 'screen' ? 'screen' : k === 'add' ? 'add' : 'normal';
}
function blendOut(l: Layer): string {
  const orig = l.remix?.blend || 'Normal';
  if (blendIn(orig) === l.blend) return orig; // unchanged (keeps modes Rig Desk can't show, like HardMix)
  return l.blend === 'normal' ? 'Normal' : l.blend[0].toUpperCase() + l.blend.slice(1);
}

/** write the project back into the original .pngRemix data */
export function projectToRemix(p: Project, src: Uint8Array): Uint8Array {
  const root = readVarFile(src);
  const arrGV = dget(root, 'sprites_array')!;
  const sprites = arrGV.v as GV[];
  const byId = new Map<number, GV>();
  for (const s of sprites) byId.set(num(dget(s, 'sprite_id')), s);
  const dx = p.remix?.dx || 0, dy = p.remix?.dy || 0;
  const L = new Map(p.layers.map((l) => [l.id, l]));
  const usedIds = new Set(byId.keys());
  const newId = () => { let v = 0; do v = 1 + Math.floor(Math.random() * 4e9); while (usedIds.has(v)); usedIds.add(v); return v; };
  // layers made in Rig Desk (folders, duplicates) become new sprites cloned from a similar one
  const folderTpl = sprites.find((s) => dget((dget(s, 'states')?.v as GV[])?.[0], 'folder')?.v);
  for (const l of p.layers) {
    if (l.kind === 'bone') continue;
    if (l.remix && byId.has(l.remix.sid)) continue;
    const tpl = (l.remix && byId.get(l.remix.sid)) || (l.isGroup ? folderTpl : undefined) || sprites[0];
    if (!tpl) continue;
    const c: GV = structuredClone(tpl);
    const sid = newId();
    setInt(c, 'sprite_id', sid);
    if (l.isGroup) { setInt(c, 'image_id', 0); const st0 = (dget(c, 'states')!.v as GV[])[0]; dset(st0, 'folder', true); }
    else if (l.remix) setInt(c, 'image_id', l.remix.img);
    l.remix = { ...(l.remix || { img: 0, kind: 'Sprite2D', rdrag: 0, blend: 'Normal' }), sid, off: l.remix?.off || { x: 0, y: 0 } } as any;
    byId.set(sid, c);
  }
  const sidOf = (l: Layer | undefined | null): number => (l && l.remix ? l.remix.sid : 0);
  // anchor of every layer in "Remix numbers" (the canvas shift removed); base translation counts as moving the anchor
  const anchor = (l: Layer) => ({ x: l.pivot.x + (l.base?.x || 0) - dx, y: l.pivot.y + (l.base?.y || 0) - dy });
  const centre = (l: Layer) => (l.isGroup ? { x: l.pivot.x - dx + (l.remix?.off.x || 0), y: l.pivot.y - dy + (l.remix?.off.y || 0) } : { x: l.x + l.w / 2 - dx, y: l.y + l.h / 2 - dy });
  const out: GV[] = [];
  const done = new Set<number>();
  const emit = (l: Layer) => {
    const sid = sidOf(l); const s = byId.get(sid);
    if (!s || done.has(sid)) return;
    done.add(sid);
    let par = l.parent ? L.get(l.parent) || null : null;
    while (par && par.kind === 'bone') par = par.parent ? L.get(par.parent) || null : null; // bones don't exist in Remix
    const st = (dget(s, 'states')!.v as GV[])[0];
    const a = anchor(l);
    const pc = par ? centre(par) : { x: 0, y: 0 };
    const pos: [number, number] = [a.x - pc.x, a.y - pc.y];
    const c = centre(l);
    const off: [number, number] = l.isGroup ? [l.remix?.off.x || 0, l.remix?.off.y || 0] : [c.x - (l.pivot.x - dx), c.y - (l.pivot.y - dy)];
    setStr(s, 'sprite_name', l.name);
    setInt(s, 'parent_id', sidOf(par));
    setVec(st, 'position', pos); setVec(st, 'offset', off);
    setNum(st, 'rotation', ((l.base?.rot || 0) * Math.PI) / 180);
    setVec(st, 'scale', [l.base?.sx ?? 1, l.base?.sy ?? 1]);
    setInt(st, 'z_index', Math.round(l.z || 0));
    setBool(st, 'visible', l.visible);
    setInt(st, 'clip', l.clipChildren ? (l.clipOnly ? 1 : 2) : 0);
    setStr(st, 'blend_mode', blendOut(l));
    setBool(s, 'is_collapsed', !!l.collapsed);
    const m = l.mv || defaultMovement();
    setNum(st, 'xAmp', m.xAmp); setNum(st, 'xFrq', m.xFreq); setNum(st, 'yAmp', m.yAmp); setNum(st, 'yFrq', m.yFreq);
    setNum(st, 'rot_degree', m.rotDeg); setNum(st, 'rot_frq', m.rotFreq); setNum(st, 'rLimitMin', m.rotMin); setNum(st, 'rLimitMax', m.rotMax);
    setBool(st, 'should_rotate', m.autoRot); setNum(st, 'should_rot_speed', m.rotSpeed);
    setNum(st, 'dragSpeed', m.drag); setNum(st, 'stretchAmount', m.stretch);
    setNum(st, 'rdragStr', l.remix?.rdrag ?? 0);
    const blink = l.behaviors.find((b) => b.type === 'blink');
    setBool(st, 'should_blink', !!blink);
    if (blink) setBool(st, 'open_eyes', (blink as any).role !== 'closed');
    setBool(st, 'should_talk', !!l.speak);
    if (l.speak) setBool(st, 'open_mouth', l.speak === 'open');
    if (l.toggle !== undefined) { setBool(s, 'is_asset', true); setBool(s, 'was_active_before', l.toggle); }
    out.push(s);
    // children right after their parent, in Rig Desk's sibling order
    for (const k of p.layers) if (k.parent === l.id) { if (k.kind === 'bone') { for (const kk of p.layers) if (kk.parent === k.id) emit(kk); } else emit(k); }
  };
  for (const l of p.layers) {
    if (l.kind === 'bone') continue;
    let par = l.parent ? L.get(l.parent) : undefined;
    while (par && par.kind === 'bone') par = par.parent ? L.get(par.parent) : undefined;
    if (!par) emit(l);
  }
  for (const l of p.layers) if (l.kind !== 'bone') emit(l); // anything missed
  // keep Remix's original order when the sibling order didn't change (so an unedited file stays identical)
  const parentOf = (s: GV) => num(dget(s, 'parent_id'));
  const sibs = (list: GV[]) => { const m = new Map<number, number[]>(); for (const s of list) { const k = parentOf(s); if (!m.has(k)) m.set(k, []); m.get(k)!.push(num(dget(s, 'sprite_id'))); } return m; };
  const kept = sprites.filter((s) => done.has(num(dget(s, 'sprite_id'))));
  const a1 = sibs(kept), a2 = sibs(out);
  const same = kept.length === out.length && [...a2].every(([k, v]) => (a1.get(k) || []).join() === v.join());
  arrGV.v = same ? kept : out; // sprites deleted in Rig Desk are left out
  return writeVarFile(root);
}

// setters that only touch a value when it really changed (so untouched numbers stay bit-identical)
function setNum(d: GV, k: string, v: number) {
  const g = dget(d, k);
  if (g && typeof g.v === 'number') {
    if (Math.abs(g.v - v) <= EPS) return;
    // Remix keeps untouched defaults as whole numbers; a fractional value needs a float
    if (g.t === T.INT && !Number.isInteger(v)) { g.t = T.FLOAT; g.h = T.FLOAT | (1 << 16); }
    g.v = g.t === T.INT ? Math.round(v) : v;
    return;
  }
  if (!g && Math.abs(v) > EPS) (d.v as GDict).push([{ t: T.STRING, h: T.STRING, v: k }, { t: T.FLOAT, h: T.FLOAT | (1 << 16), v }]);
}
function setInt(d: GV, k: string, v: number) {
  const g = dget(d, k);
  if (g) { if (g.v !== v) { g.v = v; if (g.t === T.INT && Math.abs(v) > 2147483647) g.h |= 1 << 16; } return; }
  (d.v as GDict).push([{ t: T.STRING, h: T.STRING, v: k }, { t: T.INT, h: Math.abs(v) > 2147483647 ? T.INT | (1 << 16) : T.INT, v }]);
}
function setBool(d: GV, k: string, v: boolean) {
  const g = dget(d, k);
  if (g) { if (!!g.v !== v) g.v = v; return; }
  dset(d, k, v);
}
function setStr(d: GV, k: string, v: string) {
  const g = dget(d, k);
  if (g) { if (g.v !== v) g.v = v; return; }
  dset(d, k, v);
}
function setVec(d: GV, k: string, v: [number, number]) {
  const g = dget(d, k);
  if (g && Array.isArray(g.v)) { if (Math.abs(g.v[0] - v[0]) > EPS || Math.abs(g.v[1] - v[1]) > EPS) g.v = [v[0], v[1]]; return; }
  (d.v as GDict).push([{ t: T.STRING, h: T.STRING, v: k }, { t: T.VECTOR2, h: T.VECTOR2, v }]);
}
