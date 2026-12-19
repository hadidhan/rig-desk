// Rig Desk "Animate" format: layers from a PSD + simple behaviours.
// Every motion repeats a whole number of times per loop, so exported GIFs loop seamlessly.

export type BehaviorType = 'sway' | 'bend' | 'breathe' | 'bounce' | 'float' | 'blink' | 'talk' | 'spin' | 'look' | 'wobble' | 'move' | 'turn';

export interface Behavior {
  type: BehaviorType;
  amp: number;      // meaning depends on type (degrees, % of size, …)
  cycles: number;   // whole repeats per loop
  phase: number;    // 0..1 offset
  // extra options
  role?: 'squash' | 'open' | 'closed';  // blink
  lag?: number;     // bend: wave delay from root to tip (0..1)
  squash?: number;  // bounce: squash & stretch amount (0..1)
  dir?: number;     // move: direction in degrees (0 = right, 90 = down)
  ease?: number;    // move: 0 = smooth back-and-forth, 1 = one way then jump back (loops like a conveyor)
}

export type Prop = 'x' | 'y' | 'rot' | 'sx' | 'sy' | 'op' | 'ry' | 'rx';
export const PROPS: { id: Prop; label: string; def: number; step: number; unit: string }[] = [
  { id: 'x', label: 'Move X', def: 0, step: 1, unit: 'px' }, { id: 'y', label: 'Move Y', def: 0, step: 1, unit: 'px' },
  { id: 'rot', label: 'Rotate', def: 0, step: 0.5, unit: '°' }, { id: 'sx', label: 'Scale X', def: 1, step: 0.01, unit: '×' },
  { id: 'sy', label: 'Scale Y', def: 1, step: 0.01, unit: '×' }, { id: 'op', label: 'Opacity', def: 1, step: 0.01, unit: '' },
  { id: 'ry', label: 'Turn 3D', def: 0, step: 1, unit: '°' }, { id: 'rx', label: 'Nod 3D', def: 0, step: 1, unit: '°' },
];
export interface Key { t: number; v: number; ease: 'linear' | 'smooth' | 'step'; }
export interface Physics { on: boolean; stiffness: number; damping: number; inertia: number; gravity: number; limit: number; }
export const defaultPhysics = (): Physics => ({ on: true, stiffness: 40, damping: 5, inertia: 1, gravity: 0, limit: 45 });

export interface Layer {
  id: string;
  name: string;
  parent: string | null;
  isGroup: boolean;
  x: number; y: number; w: number; h: number; // image rect in canvas px (groups: bounds of children)
  opacity: number;
  visible: boolean;
  clip: boolean;
  blend: string;
  pivot: { x: number; y: number };
  depth: number;    // parallax for "look": back -1 … front 1
  behaviors: Behavior[];
  png?: Blob;       // stored image
  kind?: 'image' | 'folder' | 'bone';  // missing = image or folder (from isGroup)
  len?: number; angle?: number;        // bones: head = pivot, rest angle (radians, 0 = right), length px
  base?: { x: number; y: number; rot: number; sx: number; sy: number };   // pose offset that is not animated
  keys?: Partial<Record<Prop, Key[]>>;
  physics?: Physics;
  skin?: string[];  // bone ids this layer's mesh is bound to
  mv?: Movement;
  z?: number;               // Z Order, relative to the parent (like Remix)
  clipChildren?: boolean;   // children only show where this layer has paint
  flipX?: boolean; flipY?: boolean;
  collapsed?: boolean;      // folded in the layer tree
  // PNGTuber Remix features (set when a .pngRemix file is opened)
  sheet?: { h: number; v: number; fps: number; lipsync?: boolean }; // sprite sheet frames
  speak?: 'open' | 'closed';  // shown only while talking / only while quiet
  toggle?: boolean;           // a toggle (asset): currently on or off
  follow?: { x0: number; x1: number; y0: number; y1: number; r0: number; r1: number }; // follows the look direction
  clipOnly?: boolean;         // clip children but don't draw itself
  remix?: { sid: number; img: number; kind: string; off: { x: number; y: number }; rdrag: number; blend: string };
}
export const isBone = (l: Layer) => l.kind === 'bone';

/** PNGTuber Remix style movement (sine waves). Freq = repeats per loop so loops stay seamless. */
export interface Movement {
  xAmp: number; xFreq: number; yAmp: number; yFreq: number;     // px
  rotDeg: number; rotFreq: number; rotMin: number; rotMax: number; // degrees
  autoRot: boolean; rotSpeed: number;                             // turns per loop (− = counter-clockwise)
  scaleAmp: number; scaleFreq: number;                            // %
  turnAmp: number; turnFreq: number; nodAmp: number; nodFreq: number; // 3D, degrees
  stretch: number;   // squash & stretch with the up/down motion
  drag: number;      // 0 = none; higher = position lags behind (weight)
  phase: number;     // 0..1 timing offset
}
export const defaultMovement = (): Movement => ({ xAmp: 0, xFreq: 1, yAmp: 0, yFreq: 1, rotDeg: 0, rotFreq: 1, rotMin: -180, rotMax: 180, autoRot: false, rotSpeed: 1, scaleAmp: 0, scaleFreq: 1, turnAmp: 0, turnFreq: 1, nodAmp: 0, nodFreq: 1, stretch: 0, drag: 0, phase: 0 });

/** Move old-style behaviours (sway, spin, move, float) into the Remix-style movement block. */
export function migrateLayer(l: Layer, p: Project) {
  l.mv = l.mv || defaultMovement();
  const keep: Behavior[] = [];
  for (const b of l.behaviors) {
    if (b.type === 'sway') { l.mv.rotDeg = b.amp; l.mv.rotFreq = b.cycles; l.mv.phase = b.phase; }
    else if (b.type === 'spin') { l.mv.autoRot = true; l.mv.rotSpeed = b.amp || 1; }
    else if (b.type === 'float') { l.mv.yAmp = -(b.amp / 100) * p.height; l.mv.yFreq = b.cycles; l.mv.phase = b.phase; }
    else if (b.type === 'move') { const d = ((b.dir ?? 90) * Math.PI) / 180, dist = (b.amp / 100) * Math.max(p.width, p.height); l.mv.xAmp = Math.round(Math.cos(d) * dist); l.mv.yAmp = Math.round(Math.sin(d) * dist); l.mv.xFreq = l.mv.yFreq = b.cycles; l.mv.phase = b.phase; }
    else if (b.type === 'turn') { if ((b.dir ?? 0) === 90) { l.mv.nodAmp = b.amp; l.mv.nodFreq = b.cycles; } else { l.mv.turnAmp = b.amp; l.mv.turnFreq = b.cycles; } }
    else keep.push(b);
  }
  l.behaviors = keep;
  if (l.z === undefined) l.z = 0;
}

/** Drawing order like Remix/Godot: parent first, then its children (bottom to top), then Z Order (relative to the parent) wins. */
export function drawOrder(p: Project): { l: Layer; clipBy: string | null }[] {
  const kids = new Map<string | null, Layer[]>();
  const ids = new Set(p.layers.map((l) => l.id));
  for (const l of p.layers) { const k = l.parent && ids.has(l.parent) ? l.parent : null; if (!kids.has(k)) kids.set(k, []); kids.get(k)!.push(l); }
  const out: { l: Layer; z: number; seq: number; clipBy: string | null }[] = [];
  let seq = 0;
  const visit = (l: Layer, zsum: number, clipBy: string | null, depth: number) => {
    const z = zsum + (l.z || 0);
    out.push({ l, z: clipBy ? Number.NaN : z, seq: seq++, clipBy });
    const cb = clipBy || (l.clipChildren && !l.isGroup && !isBone(l) ? l.id : null);
    if (depth < 40) for (const c of kids.get(l.id) || []) visit(c, z, cb, depth + 1);
  };
  for (const r of kids.get(null) || []) visit(r, 0, null, 0);
  // clipped subtrees stay right after their clipping parent
  const head = out.filter((e) => !e.clipBy);
  head.sort((a, b) => a.z - b.z || a.seq - b.seq);
  const res: { l: Layer; clipBy: string | null }[] = [];
  for (const e of head) {
    res.push({ l: e.l, clipBy: null });
    if (e.l.clipChildren) for (const c of out.filter((x) => x.clipBy === e.l.id).sort((a, b) => ((a.l.z || 0) - (b.l.z || 0)) || a.seq - b.seq)) res.push({ l: c.l, clipBy: e.l.id });
  }
  return res;
}

export interface Project {
  version: 1;
  name: string;
  width: number; height: number;
  loop: number;         // seconds
  blinks: number[];     // blink start times as fractions of the loop
  lookMode: 'none' | 'wander' | 'pointer';
  lookAmount: number;   // % of canvas width at depth 1
  template: string;
  layers: Layer[];      // draw order bottom -> top (parents may appear anywhere)
  remix?: { dx: number; dy: number; file: string }; // opened from a .pngRemix file
  talking?: boolean;    // preview: mouth open
}

export const BEHAVIORS: { type: BehaviorType; label: string; amp: [number, number, number]; unit: string; help: string }[] = [
  { type: 'move', label: 'Move (slide)', amp: [0, 40, 0.5], unit: '%', help: 'Slides along a direction and back, at its own speed. One-way mode loops like a conveyor.' },
  { type: 'sway', label: 'Rotate (swing)', amp: [0, 30, 0.5], unit: '°', help: 'Rotates around the pivot, like a head tilt or a swinging tail.' },
  { type: 'bend', label: 'Bend (hair, cloth)', amp: [0, 40, 0.5], unit: '%', help: 'Bends from the pivot (root) to the tip like a hair strand or ribbon.' },
  { type: 'breathe', label: 'Breathe', amp: [0, 10, 0.1], unit: '%', help: 'Gently stretches up and down from the pivot.' },
  { type: 'bounce', label: 'Bounce', amp: [0, 20, 0.5], unit: '%', help: 'Hops up and down with squash and stretch. Great for emotes.' },
  { type: 'float', label: 'Float', amp: [0, 10, 0.1], unit: '%', help: 'Drifts up and down softly.' },
  { type: 'wobble', label: 'Wobble (jelly)', amp: [0, 20, 0.5], unit: '%', help: 'Jelly-like squish left and right.' },
  { type: 'turn', label: 'Turn 3D (look sideways)', amp: [0, 89, 1], unit: '°', help: 'Turns like a 3D head or card: Y = left/right, X = up/down. Parts inside move by their depth, so a face really turns. Set depth on eyes, nose, front hair (+) and back hair (−).' },
  { type: 'spin', label: 'Rotate (spin)', amp: [-4, 4, 1], unit: 'turns', help: 'Full turns per loop around the pivot.' },
  { type: 'look', label: 'Follow look', amp: [0, 3, 0.05], unit: '×', help: 'Moves with the look direction (pointer or wander). Pupils, face parts.' },
  { type: 'blink', label: 'Blink', amp: [0, 1, 1], unit: '', help: 'Squash closes this eye. Or mark an open-eye layer and a closed-eye layer.' },
  { type: 'talk', label: 'Talk (cycle children)', amp: [1, 30, 1], unit: 'fps', help: 'On a group: shows its layers one after another, like mouth frames.' },
];

export function defaultBehavior(type: BehaviorType): Behavior {
  const amp: Record<BehaviorType, number> = { turn: 25, move: 5, sway: 4, bend: 10, breathe: 1.5, bounce: 6, float: 2, blink: 1, talk: 10, spin: 1, look: 1, wobble: 6 };
  return { type, amp: amp[type], cycles: type === 'talk' || type === 'spin' ? 1 : type === 'bounce' || type === 'wobble' ? 2 : 1, phase: 0, role: type === 'blink' ? 'squash' : undefined, lag: type === 'bend' ? 0.35 : undefined, squash: type === 'bounce' ? 0.5 : undefined, dir: type === 'move' ? 90 : type === 'turn' ? 0 : undefined, ease: type === 'move' ? 0 : undefined };
}

// ---------- templates ----------
const RX = {
  ignore: /background|^bg\b|\bbg$|backdrop|latar/i,
  body: /body|torso|chest|badan|tubuh|shirt|baju|cloth(?!.*(ribbon))/i,
  head: /^head|kepala|^face$|wajah/i,
  closedEye: /(eye|mata).*(close|shut|tutup|blink)|(close|shut|tutup|blink).*(eye|mata)|^blink/i,
  eye: /eye|mata|iris|pupil|sclera|lash|bulu.?mata/i,
  pupil: /iris|pupil|highlight|hl\b/i,
  mouth: /mouth|mulut|lip|bibir/i,
  brow: /brow|alis/i,
  hairFront: /(front|bang|fringe|poni|depan).*hair|hair.*(front|bang|fringe|depan)|^bang|poni/i,
  hairBack: /(back|belakang).*hair|hair.*(back|belakang)/i,
  hair: /hair|rambut|ponytail|twintail|braid|strand|kepang|side.?lock/i,
  ahoge: /ahoge|antenna/i,
  ear: /ear|telinga/i,
  tail: /tail|ekor/i,
  cloth: /ribbon|bow|pita|scarf|cape|jubah|skirt|rok|sleeve|lengan|tie|dasi|earring|anting|accessor|aksesor|chain|strap|tassel|feather|bulu|ornament|hood/i,
};

export const TEMPLATES: { id: string; label: string; help: string }[] = [
  { id: 'idle', label: 'Idle illustration', help: 'Breathing, hair and cloth sway, blinking, eyes looking around.' },
  { id: 'wind', label: 'Windy', help: 'Hair and cloth blow in a stronger, flowing wave.' },
  { id: 'bounce', label: 'Emote: bounce', help: 'Happy hop with squash and stretch, plus blink.' },
  { id: 'jelly', label: 'Emote: jelly', help: 'Squishy wobble, good for cute reactions.' },
  { id: 'nod', label: 'Emote: nod', help: 'Head nods yes; hair follows.' },
  { id: 'talk', label: 'Emote: talk', help: 'Mouth frames cycle (put mouth shapes in a group named "mouth").' },
  { id: 'none', label: 'Clear all motion', help: 'Removes every behaviour so you can start from scratch.' },
];

/** Pivot at the edge where a strand/part is attached, guessed from its name and position. */
function guessPivot(l: Layer, p: Project, mode: 'top' | 'bottom' | 'center' | 'near-center'): { x: number; y: number } {
  if (mode === 'top') return { x: l.x + l.w / 2, y: l.y + l.h * 0.05 };
  if (mode === 'bottom') return { x: l.x + l.w / 2, y: l.y + l.h * 0.95 };
  if (mode === 'center') return { x: l.x + l.w / 2, y: l.y + l.h / 2 };
  // the edge closest to the middle of the picture (where a tail/ear attaches)
  const cx = p.width / 2, cy = p.height / 2;
  const cands = [
    { x: l.x + l.w / 2, y: l.y }, { x: l.x + l.w / 2, y: l.y + l.h },
    { x: l.x, y: l.y + l.h / 2 }, { x: l.x + l.w, y: l.y + l.h / 2 },
  ];
  cands.sort((a, b) => Math.hypot(a.x - cx, a.y - cy) - Math.hypot(b.x - cx, b.y - cy));
  return cands[0];
}

export function applyTemplate(p: Project, id: string) {
  p.template = id;
  const layers = p.layers;
  ancestorsSrc = layers;
  for (const l of layers) { l.behaviors = []; l.depth = 0; }
  if (id === 'none') { p.lookMode = 'none'; return; }
  const roots = layers.filter((l) => !l.parent && !RX.ignore.test(l.name));
  const parentName = (l: Layer): string => { let s = ''; let q: Layer | undefined = l; while (q) { s += ' ' + q.name; q = layers.find((x) => x.id === q!.parent); } return s; };
  const strong = id === 'wind' ? 2.2 : 1;
  let k = 0;
  p.lookMode = id === 'idle' || id === 'wind' ? 'wander' : 'none';
  p.blinks = p.loop >= 3 ? [0.35, 0.8] : [0.6];
  // eye groups blink as a whole (so lashes, whites and pupils close together)
  const closed = hasClosedEye(layers);
  const eyeGroups = new Set<string>();
  if (!closed) for (const g of layers) if (g.isGroup && RX.eye.test(g.name) && !RX.brow.test(g.name) && !RX.ignore.test(parentName(g))) {
    g.pivot = { x: g.x + g.w / 2, y: g.y + g.h * 0.55 };
    g.behaviors.push({ ...defaultBehavior('blink'), role: 'squash' });
    g.depth = 0.8; eyeGroups.add(g.id);
  }
  const inEyeGroup = (l: Layer) => { let q = layers.find((x) => x.id === l.parent); while (q) { if (eyeGroups.has(q.id)) return true; q = layers.find((x) => x.id === q!.parent); } return false; };
  for (const l of layers) {
    const n = l.name, full = parentName(l);
    if (RX.ignore.test(full) || eyeGroups.has(l.id)) continue;
    k++;
    const ph = (k * 0.137) % 1;
    const add = (b: Partial<Behavior> & { type: BehaviorType }) => l.behaviors.push({ ...defaultBehavior(b.type), ...b });
    if (RX.closedEye.test(n)) { add({ type: 'blink', role: 'closed' }); continue; }
    if (l.isGroup && RX.mouth.test(n) && id === 'talk') { add({ type: 'talk', amp: 10 }); continue; }
    if (RX.ahoge.test(n)) { l.pivot = guessPivot(l, p, 'bottom'); add({ type: 'bend', amp: 14 * strong, cycles: 2, phase: ph }); l.depth = 0.4; continue; }
    if (l.isGroup && (RX.hair.test(n) || RX.cloth.test(n))) continue; // children carry the bend
    if (RX.hairFront.test(n)) { l.pivot = guessPivot(l, p, 'top'); add({ type: 'bend', amp: 5 * strong, cycles: 1, phase: ph, lag: 0.4 }); l.depth = 0.7; continue; }
    if (RX.hairBack.test(n)) { l.pivot = guessPivot(l, p, 'top'); add({ type: 'bend', amp: 6 * strong, cycles: 1, phase: ph, lag: 0.45 }); l.depth = -0.4; continue; }
    if (!l.isGroup && RX.hair.test(full)) { l.pivot = guessPivot(l, p, 'top'); add({ type: 'bend', amp: 7 * strong, cycles: 1, phase: ph, lag: 0.4 }); l.depth = 0.5; continue; }
    if (RX.tail.test(n)) { l.pivot = guessPivot(l, p, 'near-center'); add({ type: 'sway', amp: 10 * strong, cycles: 1, phase: ph }); add({ type: 'bend', amp: 8 * strong, cycles: 1, phase: ph + 0.2 }); continue; }
    if (RX.ear.test(n)) { l.pivot = guessPivot(l, p, 'bottom'); add({ type: 'sway', amp: 3, cycles: 2, phase: ph }); l.depth = 0.3; continue; }
    if (!l.isGroup && RX.cloth.test(n)) { l.pivot = guessPivot(l, p, 'top'); add({ type: 'bend', amp: 8 * strong, cycles: id === 'wind' ? 2 : 1, phase: ph }); continue; }
    if (!l.isGroup && RX.pupil.test(n)) { add({ type: 'look', amp: 1.6 }); l.depth = 1; continue; }
    if (!l.isGroup && (RX.eye.test(full) || RX.brow.test(n) || RX.mouth.test(full))) {
      l.depth = inEyeGroup(l) ? 0 : 0.8;
      if (RX.eye.test(n) && !RX.brow.test(n) && !inEyeGroup(l)) add({ type: 'blink', role: closed ? 'open' : 'squash' });
      continue;
    }
    if (RX.head.test(n) && !ancestorMatches(l, RX.head)) { l.pivot = guessPivot(l, p, 'bottom'); l.depth = 0.5; if (id === 'nod') add({ type: 'sway', amp: 6, cycles: 2 }); else add({ type: 'sway', amp: 1.5, cycles: 1, phase: 0.25 }); continue; }
    if (RX.body.test(n) && (id === 'idle' || id === 'wind')) { l.pivot = guessPivot(l, p, 'bottom'); add({ type: 'breathe', amp: 1.2, cycles: p.loop >= 3 ? 2 : 1 }); continue; }
  }
  // whole-character motion on the top-level parts
  const target = roots.length === 1 ? roots : roots.filter((r) => !RX.ignore.test(r.name));
  // several top-level parts move as one: they share one pivot at the bottom of their union
  const ux0 = Math.min(...target.map((r) => r.x)), ux1 = Math.max(...target.map((r) => r.x + r.w)), uy1 = Math.max(...target.map((r) => r.y + r.h));
  const shared = { x: (ux0 + ux1) / 2, y: uy1 };
  for (const r of target) {
    if (id === 'bounce') { r.pivot = { ...shared }; r.behaviors.push({ ...defaultBehavior('bounce'), amp: 7, cycles: 2, squash: 0.6 }); }
    if (id === 'jelly') { r.pivot = { ...shared }; r.behaviors.push({ ...defaultBehavior('wobble'), amp: 8, cycles: 2 }); }
    if (id === 'talk') { r.pivot = { ...shared }; r.behaviors.push({ ...defaultBehavior('bounce'), amp: 2, cycles: 4, squash: 0.3 }); }
    if (id === 'idle' && !layers.some((l) => l.behaviors.some((b) => b.type === 'breathe'))) { r.pivot = { ...shared }; r.behaviors.push({ ...defaultBehavior('breathe'), amp: 1, cycles: p.loop >= 3 ? 2 : 1 }); }
  }
}
function ancestorMatches(l: Layer, re: RegExp): boolean { return ancestorOf(l).some((a) => re.test(a.name)); }
let ancestorsSrc: Layer[] = [];
function ancestorOf(l: Layer): Layer[] { const out: Layer[] = []; let q = ancestorsSrc.find((x) => x.id === l.parent); while (q) { out.push(q); q = ancestorsSrc.find((x) => x.id === q!.parent); } return out; }
function hasClosedEye(layers: Layer[]) { return layers.some((l) => RX.closedEye.test(l.name)); }

// ---------- evaluation ----------
export type Mat = [number, number, number, number, number, number]; // a b c d e f  (x' = a x + c y + e)
export const IDENT: Mat = [1, 0, 0, 1, 0, 0];
export function mul(m: Mat, n: Mat): Mat {
  return [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
}
const TAU = Math.PI * 2;

export interface Pose {
  world: Map<string, Mat>;
  alpha: Map<string, number>;          // effective opacity (0 hides)
  bend: Map<string, { amp: number; ang: number; lag: number; dir: { x: number; y: number }; len: number }[]>;
  frame?: Map<string, number>;         // sprite-sheet frame per layer
}

/** blink curve: 0 open … 1 closed, fast close and slightly slower open */
export function blinkAmount(p: Project, t: number): number {
  const dur = 0.16 / p.loop; // fraction of loop
  const f = ((t / p.loop) % 1 + 1) % 1;
  let v = 0;
  for (const b of p.blinks) {
    let d = f - b; if (d < 0) d += 1;
    if (d < dur) { const u = d / dur; v = Math.max(v, u < 0.4 ? u / 0.4 : 1 - (u - 0.4) / 0.6); }
  }
  return v;
}

export function lookAt(p: Project, t: number, pointer: { x: number; y: number }): { x: number; y: number } {
  if (p.lookMode === 'pointer') return pointer;
  if (p.lookMode === 'wander') { const f = (t / p.loop) * TAU; return { x: Math.sin(f) * 0.8, y: Math.sin(f * 2) * 0.3 }; }
  return { x: 0, y: 0 };
}

/** Keyframe value at time t. Keys wrap around the loop so animations repeat without a jump. */
export function sampleKeys(keys: Key[] | undefined, t: number, loop: number, def: number): number {
  if (!keys || !keys.length) return def;
  if (keys.length === 1) return keys[0].v;
  const ks = keys; // kept sorted by time
  let i = ks.findIndex((k) => k.t > t);
  let a: Key, b: Key, span: number, u: number;
  if (i === -1) { a = ks[ks.length - 1]; b = ks[0]; span = loop - a.t + b.t; u = span > 0 ? (t - a.t) / span : 0; }
  else if (i === 0) { a = ks[ks.length - 1]; b = ks[0]; span = loop - a.t + b.t; u = span > 0 ? (t + loop - a.t) / span : 0; }
  else { a = ks[i - 1]; b = ks[i]; span = b.t - a.t; u = span > 0 ? (t - a.t) / span : 0; }
  if (a.ease === 'step') return a.v;
  if (a.ease === 'smooth') u = u * u * (3 - 2 * u);
  return a.v + (b.v - a.v) * u;
}
export function setKey(l: Layer, prop: Prop, t: number, v: number, ease: Key['ease'] = 'smooth') {
  l.keys = l.keys || {};
  const arr = (l.keys[prop] = l.keys[prop] || []);
  const near = arr.find((k) => Math.abs(k.t - t) < 1e-3);
  if (near) near.v = v; else arr.push({ t, v, ease });
  arr.sort((x, y) => x.t - y.t);
}

/** Physics state that carries over between frames (spring-pendulum per node). */
export class Sim {
  st = new Map<string, { phi: number; om: number; ax: number; ay: number; vx: number; vy: number; ang: number; angV: number; init: boolean }>();
  reset() { this.st.clear(); }
}

const angOf = (m: Mat) => Math.atan2(m[1], m[0]);

/** M = T(t) * T(P) * R * S * T(-P). Bones scale along their own direction (like Spine). */
function localMatrix(l: Layer, rot: number, sx: number, sy: number, tx: number, ty: number): Mat {
  const c = Math.cos(rot), s = Math.sin(rot), px = l.pivot.x, py = l.pivot.y;
  let a = sx, b = 0, cc = 0, d = sy;
  if (l.kind === 'bone' && (sx !== 1 || sy !== 1)) {
    const ca = Math.cos(l.angle || 0), sa = Math.sin(l.angle || 0);
    a = ca * ca * sx + sa * sa * sy; d = sa * sa * sx + ca * ca * sy; b = cc = ca * sa * (sx - sy);
  }
  // R * [a cc; b d]  (column-major Mat: [m00, m10, m01, m11, tx, ty])
  const m: Mat = [c * a - s * b, s * a + c * b, c * cc - s * d, s * cc + c * d, 0, 0];
  m[4] = px + tx - (m[0] * px + m[2] * py);
  m[5] = py + ty - (m[1] * px + m[3] * py);
  return m;
}
/** setup: show the rest pose only (Spine "Setup" mode): no keys, motions, physics or looking */
export function evaluate(p: Project, t: number, pointer = { x: 0, y: 0 }, sim?: Sim, dt = 0, opts?: { setup?: boolean }): Pose {
  const setup = !!opts?.setup;
  const frame = new Map<string, number>();
  const world = new Map<string, Mat>();
  const alpha = new Map<string, number>();
  const bend: Pose['bend'] = new Map();
  const byId = new Map(p.layers.map((l) => [l.id, l]));
  const blink = blinkAmount(p, t);
  const look = lookAt(p, t, pointer);
  const lookPx = (p.lookAmount / 100) * p.width;
  const f = t / p.loop;
  const turnW = new Map<string, { y: number; x: number }>(); // accumulated 3D turn (radians) from parents
  const local = (l: Layer, extraRot: number, inherited: { y: number; x: number }): { m: Mat; a: number; turn: { y: number; x: number } } => {
    let rot = extraRot, sx = 1, sy = 1, tx = 0, ty = 0, a = l.opacity * (l.visible ? 1 : 0);
    let ry = 0, rx = 0;
    if (l.base) { tx += l.base.x; ty += l.base.y; rot += (l.base.rot * Math.PI) / 180; sx *= l.base.sx; sy *= l.base.sy; }
    if (setup) {
      if (l.flipX) sx = -sx;
      if (l.flipY) sy = -sy;
      return { m: localMatrix(l, rot, sx, sy, tx, ty), a, turn: { y: 0, x: 0 } };
    }
    if (l.keys) {
      tx += sampleKeys(l.keys.x, t, p.loop, 0); ty += sampleKeys(l.keys.y, t, p.loop, 0);
      rot += (sampleKeys(l.keys.rot, t, p.loop, 0) * Math.PI) / 180;
      sx *= sampleKeys(l.keys.sx, t, p.loop, 1); sy *= sampleKeys(l.keys.sy, t, p.loop, 1);
      a *= sampleKeys(l.keys.op, t, p.loop, 1);
      ry += (sampleKeys(l.keys.ry, t, p.loop, 0) * Math.PI) / 180;
      rx += (sampleKeys(l.keys.rx, t, p.loop, 0) * Math.PI) / 180;
    }
    if (l.base) { ry += (((l.base as any).ry || 0) * Math.PI) / 180; rx += (((l.base as any).rx || 0) * Math.PI) / 180; }
    tx += look.x * l.depth * lookPx; ty += -look.y * l.depth * lookPx * 0.6;
    if (l.follow) {
      const fo = l.follow;
      tx += (fo.x0 + fo.x1) / 2 + ((fo.x1 - fo.x0) / 2) * look.x;
      ty += (fo.y0 + fo.y1) / 2 - ((fo.y1 - fo.y0) / 2) * look.y;
      rot += (((fo.r0 + fo.r1) / 2 + ((fo.r1 - fo.r0) / 2) * look.x) * Math.PI) / 180;
    }
    if (l.toggle === false) a = 0;
    if (l.speak) a *= (l.speak === 'open') === !!p.talking ? 1 : 0;
    const mv = l.mv;
    if (mv) {
      const ph = mv.phase;
      // Remix files: Frq is radians per second (sin(time × Frq)), like in PNGTuber Remix
      const S = p.remix ? (freq: number) => Math.sin(t * freq + TAU * ph) : (freq: number) => Math.sin(TAU * (freq * f + ph));
      tx += mv.xAmp * S(mv.xFreq);
      const yw = S(mv.yFreq);
      ty += mv.yAmp * yw;
      let r = mv.rotDeg * S(mv.rotFreq);
      if (!mv.autoRot) r = Math.max(mv.rotMin, Math.min(mv.rotMax, r));
      else r += p.remix ? (mv.rotSpeed * 60 * t * 180) / Math.PI : 360 * mv.rotSpeed * f;
      rot += (r * Math.PI) / 180;
      if (mv.scaleAmp) { const k = 1 + (mv.scaleAmp / 100) * S(mv.scaleFreq); sx *= k; sy *= k; }
      if (mv.turnAmp) ry += (mv.turnAmp * Math.PI / 180) * S(mv.turnFreq);
      if (mv.nodAmp) rx += (mv.nodAmp * Math.PI / 180) * S(mv.nodFreq);
      if (mv.stretch && mv.yAmp && !p.remix) {
        // squash when moving fast up/down (velocity of the Y wave)
        const v = Math.cos(TAU * (mv.yFreq * f + ph)) * Math.sign(mv.yAmp);
        const k = 1 + (mv.stretch / 100) * v;
        sy *= k; sx /= Math.sqrt(Math.max(0.2, k));
      }
    }
    if (l.flipX) sx = -sx;
    if (l.flipY) sy = -sy;
    for (const b of l.behaviors) {
      const w = Math.sin(TAU * (b.cycles * f + b.phase));
      switch (b.type) {
        case 'sway': rot += (b.amp * Math.PI / 180) * w; break;
        case 'spin': rot += TAU * b.amp * f; break;
        case 'turn': { const a2 = (b.amp * Math.PI / 180) * w; if ((b.dir ?? 0) === 90) rx += a2; else ry += a2; break; }
        case 'move': {
          const d = ((b.dir ?? 90) * Math.PI) / 180;
          const u = ((b.cycles * f + b.phase) % 1 + 1) % 1;
          const k = b.ease ? u * 2 - 1 : w;      // one-way sawtooth or smooth back-and-forth
          const dist = (b.amp / 100) * Math.max(p.width, p.height) * k;
          tx += Math.cos(d) * dist; ty += Math.sin(d) * dist;
          break;
        }
        case 'breathe': sy *= 1 + (b.amp / 100) * (0.5 + 0.5 * w); sx *= 1 - (b.amp / 300) * (0.5 + 0.5 * w); break;
        case 'float': ty += -(b.amp / 100) * p.height * w; break;
        case 'bounce': {
          const u = ((b.cycles * f + b.phase) % 1 + 1) % 1;
          const hop = Math.sin(Math.PI * u);
          ty += -(b.amp / 100) * p.height * hop;
          const land = Math.max(0, 1 - Math.min(u, 1 - u) * 8);
          const sq = (b.squash ?? 0.5) * 0.25;
          sy *= 1 - sq * land + sq * 0.6 * hop; sx *= 1 + sq * land - sq * 0.3 * hop;
          break;
        }
        case 'wobble': { const s = (b.amp / 100) * w; sx *= 1 + s; sy *= 1 - s; break; }
        case 'look': tx += look.x * b.amp * lookPx * 0.5; ty += -look.y * b.amp * lookPx * 0.35; break;
        case 'blink':
          if (b.role === 'closed') a *= blink > 0.5 ? 1 : 0;
          else if (b.role === 'open') a *= blink > 0.5 ? 0 : 1;
          else sy *= 1 - 0.9 * blink;
          break;
        case 'bend': {
          const dir = bendDir(l);
          const len = Math.abs(dir.x) > 0.5 ? l.w : l.h;
          const arr = bend.get(l.id) || [];
          arr.push({ amp: (b.amp / 100) * len, ang: TAU * (b.cycles * f + b.phase), lag: (b.lag ?? 0.35) * TAU * 0.5, dir, len });
          bend.set(l.id, arr);
          break;
        }
      }
    }
    // 3D turn: this layer squashes, and the parent's turn shifts it by its depth (parallax)
    if (ry) sx *= Math.cos(ry);
    if (rx) sy *= Math.cos(rx);
    const shift = (p.width * 0.08);
    if (inherited.y) tx += Math.sin(inherited.y) * l.depth * shift;
    if (inherited.x) ty += -Math.sin(inherited.x) * l.depth * shift;
    return { m: localMatrix(l, rot, sx, sy, tx, ty), a, turn: { y: inherited.y + ry, x: inherited.x + rx } };
  };
  const visit = (l: Layer, guard = 0): { m: Mat; a: number } => {
    const got = world.get(l.id);
    if (got) return { m: got, a: alpha.get(l.id)! };
    let pw: { m: Mat; a: number } = { m: IDENT, a: 1 };
    const par = l.parent ? byId.get(l.parent) : undefined;
    if (par && guard < 64) pw = visit(par, guard + 1);
    // physics: the node lags behind its parent's motion like a spring-pendulum
    let extra = 0;
    if (l.physics?.on && sim && !setup) {
      const ph = l.physics;
      const anchor = apply(pw.m, l.pivot.x, l.pivot.y);
      let s0 = sim.st.get(l.id);
      const pang = angOf(pw.m);
      if (!s0) { s0 = { phi: 0, om: 0, ax: anchor.x, ay: anchor.y, vx: 0, vy: 0, ang: pang, angV: 0, init: true }; sim.st.set(l.id, s0); }
      if (dt > 0) {
        const steps = Math.max(1, Math.ceil(dt / (1 / 120)));
        const h = dt / steps;
        const vx = (anchor.x - s0.ax) / dt, vy = (anchor.y - s0.ay) / dt;
        const accx = s0.init ? 0 : (vx - s0.vx) / dt, accy = s0.init ? 0 : (vy - s0.vy) / dt;
        let dA = pang - s0.ang; if (dA > Math.PI) dA -= TAU; if (dA < -Math.PI) dA += TAU;
        const angV = dA / dt, angA = s0.init ? 0 : (angV - s0.angV) / dt;
        const len = Math.max(20, isBone(l) ? l.len || 60 : Math.hypot(l.w, l.h) / 2);
        const restDir = isBone(l) ? (l.angle || 0) : Math.atan2(l.y + l.h / 2 - l.pivot.y, l.x + l.w / 2 - l.pivot.x);
        for (let i = 0; i < steps; i++) {
          const d = restDir + pang + s0.phi;
          const dx = Math.cos(d), dy = Math.sin(d);
          const cross = dx * accy - dy * accx;                  // how hard the anchor's acceleration swings the tip
          const grav = dx * 1 - dy * 0;                          // gravity pulls the tip toward +y (down)
          const acc = -ph.stiffness * s0.phi - ph.damping * s0.om - (ph.inertia * cross) / len - ph.inertia * angA * 0.6 + ph.gravity * 20 * grav;
          s0.om += acc * h; s0.phi += s0.om * h;
          const lim = (ph.limit * Math.PI) / 180;
          if (s0.phi > lim) { s0.phi = lim; s0.om = 0; } else if (s0.phi < -lim) { s0.phi = -lim; s0.om = 0; }
        }
        s0.vx = vx; s0.vy = vy; s0.ax = anchor.x; s0.ay = anchor.y; s0.ang = pang; s0.angV = angV; s0.init = false;
      }
      extra = s0.phi;
    }
    const me = local(l, extra, (par && turnW.get(par.id)) || { y: 0, x: 0 });
    turnW.set(l.id, me.turn);
    let m = mul(pw.m, me.m), a = me.a * pw.a;
    // Drag (Remix): the layer's position trails behind where it should be, like it has weight
    const drag = l.mv?.drag || 0;
    if (drag > 0 && sim) {
      const target = apply(m, l.pivot.x, l.pivot.y);
      const key = l.id + ':drag';
      let st = sim.st.get(key);
      if (!st) { st = { phi: 0, om: 0, ax: target.x, ay: target.y, vx: 0, vy: 0, ang: 0, angV: 0, init: true }; sim.st.set(key, st); }
      if (dt > 0) { const k = p.remix ? (drag <= 1 ? 1 : 1 - Math.pow(1 - 1 / drag, dt * 60)) : 1 - Math.exp((-dt * 14) / drag); st.ax += (target.x - st.ax) * k; st.ay += (target.y - st.ay) * k; }
      m = [m[0], m[1], m[2], m[3], m[4] + st.ax - target.x, m[5] + st.ay - target.y];
    }
    if (par) {
      const talk = par.behaviors.find((b) => b.type === 'talk');
      if (talk) {
        const kids = p.layers.filter((x) => x.parent === par.id && !isBone(x));
        const idx = Math.floor(t * talk.amp) % Math.max(1, kids.length);
        if (kids[idx]?.id !== l.id) a = 0;
      }
    }
    world.set(l.id, m); alpha.set(l.id, a);
    if (l.sheet) {
      const n = Math.max(1, l.sheet.h * l.sheet.v);
      // lipsync strips: frame 0 is quiet, the rest play while talking
      frame.set(l.id, l.sheet.lipsync ? (p.talking ? 1 + (Math.floor(t * 10) % Math.max(1, n - 1)) : 0) : Math.floor(t * Math.max(0.01, l.sheet.fps)) % n);
    }
    return { m, a };
  };
  for (const l of p.layers) visit(l);
  return { world, alpha, bend, frame };
}
export function apply(m: Mat, x: number, y: number) { return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] }; }
export function inv(m: Mat): Mat { const d = m[0] * m[3] - m[1] * m[2] || 1; return [m[3] / d, -m[1] / d, -m[2] / d, m[0] / d, (m[2] * m[5] - m[3] * m[4]) / d, (m[1] * m[4] - m[0] * m[5]) / d]; }
export function boneTail(l: Layer) { const a = l.angle || 0, n = l.len || 60; return { x: l.pivot.x + Math.cos(a) * n, y: l.pivot.y + Math.sin(a) * n }; }

/** Skin weights: each mesh vertex follows its two nearest bones (rest pose). */
export function skinWeights(l: Layer, bones: Layer[], N: number): { i: number[]; w: number[] }[] {
  const out: { i: number[]; w: number[] }[] = [];
  for (let gy = 0; gy <= N; gy++) for (let gx = 0; gx <= N; gx++) {
    const x = l.x + (gx / N) * l.w, y = l.y + (gy / N) * l.h;
    const ds = bones.map((b, i) => {
      const t0 = b.pivot, t1 = boneTail(b);
      const vx = t1.x - t0.x, vy = t1.y - t0.y, L2 = vx * vx + vy * vy || 1;
      const u = Math.max(0, Math.min(1, ((x - t0.x) * vx + (y - t0.y) * vy) / L2));
      return { i, d: Math.hypot(x - (t0.x + vx * u), y - (t0.y + vy * u)) };
    }).sort((a, b) => a.d - b.d).slice(0, 2);
    const ws = ds.map((d) => 1 / Math.pow(d.d + 8, 3));
    const sum = ws.reduce((a, b) => a + b, 0) || 1;
    out.push({ i: ds.map((d) => d.i), w: ws.map((w) => w / sum) });
  }
  return out;
}

/** Direction from root (pivot) to tip, in layer space. */
export function bendDir(l: Layer): { x: number; y: number } {
  const cx = l.x + l.w / 2, cy = l.y + l.h / 2;
  const dx = cx - l.pivot.x, dy = cy - l.pivot.y;
  if (Math.abs(dx) / l.w > Math.abs(dy) / l.h) return { x: Math.sign(dx) || 1, y: 0 };
  return { x: 0, y: Math.sign(dy) || 1 };
}

/** Bend offset (perpendicular to the strand) for a point at distance d (0 root … 1 tip). */
export function bendOffset(list: Pose['bend'] extends Map<string, infer V> ? V : never, d: number): number {
  let off = 0;
  for (const b of list) off += b.amp * Math.sin(b.ang - d * b.lag * 2) * Math.pow(Math.max(0, d), 1.6);
  return off;
}
