// Rig Desk "Animate" format: layers from a PSD + simple behaviours.
// Every motion repeats a whole number of times per loop, so exported GIFs loop seamlessly.

export type BehaviorType = 'sway' | 'bend' | 'breathe' | 'bounce' | 'float' | 'blink' | 'talk' | 'spin' | 'look' | 'wobble';

export interface Behavior {
  type: BehaviorType;
  amp: number;      // meaning depends on type (degrees, % of size, …)
  cycles: number;   // whole repeats per loop
  phase: number;    // 0..1 offset
  // extra options
  role?: 'squash' | 'open' | 'closed';  // blink
  lag?: number;     // bend: wave delay from root to tip (0..1)
  squash?: number;  // bounce: squash & stretch amount (0..1)
}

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
}

export const BEHAVIORS: { type: BehaviorType; label: string; amp: [number, number, number]; unit: string; help: string }[] = [
  { type: 'sway', label: 'Sway (rotate)', amp: [0, 30, 0.5], unit: '°', help: 'Rotates around the pivot, like a head tilt or a swinging tail.' },
  { type: 'bend', label: 'Bend (hair, cloth)', amp: [0, 40, 0.5], unit: '%', help: 'Bends from the pivot (root) to the tip like a hair strand or ribbon.' },
  { type: 'breathe', label: 'Breathe', amp: [0, 10, 0.1], unit: '%', help: 'Gently stretches up and down from the pivot.' },
  { type: 'bounce', label: 'Bounce', amp: [0, 20, 0.5], unit: '%', help: 'Hops up and down with squash and stretch. Great for emotes.' },
  { type: 'float', label: 'Float', amp: [0, 10, 0.1], unit: '%', help: 'Drifts up and down softly.' },
  { type: 'wobble', label: 'Wobble (jelly)', amp: [0, 20, 0.5], unit: '%', help: 'Jelly-like squish left and right.' },
  { type: 'spin', label: 'Spin', amp: [-4, 4, 1], unit: 'turns', help: 'Full turns per loop around the pivot.' },
  { type: 'look', label: 'Follow look', amp: [0, 3, 0.05], unit: '×', help: 'Moves with the look direction (pointer or wander). Pupils, face parts.' },
  { type: 'blink', label: 'Blink', amp: [0, 1, 1], unit: '', help: 'Squash closes this eye. Or mark an open-eye layer and a closed-eye layer.' },
  { type: 'talk', label: 'Talk (cycle children)', amp: [1, 30, 1], unit: 'fps', help: 'On a group: shows its layers one after another, like mouth frames.' },
];

export function defaultBehavior(type: BehaviorType): Behavior {
  const amp: Record<BehaviorType, number> = { sway: 4, bend: 10, breathe: 1.5, bounce: 6, float: 2, blink: 1, talk: 10, spin: 1, look: 1, wobble: 6 };
  return { type, amp: amp[type], cycles: type === 'talk' || type === 'spin' ? 1 : type === 'bounce' || type === 'wobble' ? 2 : 1, phase: 0, role: type === 'blink' ? 'squash' : undefined, lag: type === 'bend' ? 0.35 : undefined, squash: type === 'bounce' ? 0.5 : undefined };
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

export function evaluate(p: Project, t: number, pointer = { x: 0, y: 0 }): Pose {
  const world = new Map<string, Mat>();
  const alpha = new Map<string, number>();
  const bend: Pose['bend'] = new Map();
  const byId = new Map(p.layers.map((l) => [l.id, l]));
  const blink = blinkAmount(p, t);
  const look = lookAt(p, t, pointer);
  const lookPx = (p.lookAmount / 100) * p.width;
  const f = t / p.loop;
  const local = (l: Layer): { m: Mat; a: number } => {
    let rot = 0, sx = 1, sy = 1, tx = 0, ty = 0, a = l.opacity * (l.visible ? 1 : 0);
    tx += look.x * l.depth * lookPx; ty += -look.y * l.depth * lookPx * 0.6;
    for (const b of l.behaviors) {
      const w = Math.sin(TAU * (b.cycles * f + b.phase));
      switch (b.type) {
        case 'sway': rot += (b.amp * Math.PI / 180) * w; break;
        case 'spin': rot += TAU * b.amp * f; break;
        case 'breathe': sy *= 1 + (b.amp / 100) * (0.5 + 0.5 * w); sx *= 1 - (b.amp / 300) * (0.5 + 0.5 * w); break;
        case 'float': ty += -(b.amp / 100) * p.height * w; break;
        case 'bounce': {
          const u = ((b.cycles * f + b.phase) % 1 + 1) % 1;        // 0..1 per hop
          const hop = Math.sin(Math.PI * u);                        // 0 at ground, 1 at top
          ty += -(b.amp / 100) * p.height * hop;
          const land = Math.max(0, 1 - Math.min(u, 1 - u) * 8);     // squash near the ground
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
    // M = T(t) * T(P) * R * S * T(-P)
    const c = Math.cos(rot), s = Math.sin(rot), px = l.pivot.x, py = l.pivot.y;
    const m: Mat = [c * sx, s * sx, -s * sy, c * sy, 0, 0];
    m[4] = px + tx - (m[0] * px + m[2] * py);
    m[5] = py + ty - (m[1] * px + m[3] * py);
    return { m, a };
  };
  const visit = (l: Layer): { m: Mat; a: number } => {
    const got = world.get(l.id);
    if (got) return { m: got, a: alpha.get(l.id)! };
    const me = local(l);
    let m = me.m, a = me.a;
    if (l.parent) {
      const par = byId.get(l.parent);
      if (par) {
        const pw = visit(par);
        m = mul(pw.m, m); a *= pw.a;
        // talk: a group shows one child at a time
        const talk = par.behaviors.find((b) => b.type === 'talk');
        if (talk) {
          const kids = p.layers.filter((x) => x.parent === par.id);
          const idx = Math.floor(t * talk.amp) % Math.max(1, kids.length);
          if (kids[idx]?.id !== l.id) a = 0;
        }
      }
    }
    world.set(l.id, m); alpha.set(l.id, a);
    return { m, a };
  };
  for (const l of p.layers) visit(l);
  return { world, alpha, bend };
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
