// Rig Desk — Animate: turn a layered illustration (PSD from Clip Studio) into a looping animation.
import { readPsd, PsdNode } from './psd';
import { AnimRenderer } from './render';
import { BEHAVIORS, Behavior, BehaviorType, Key, Layer, Mat, PROPS, Project, Prop, Sim, TEMPLATES, apply, applyTemplate, boneTail, defaultBehavior, defaultPhysics, evaluate, inv, isBone, sampleKeys, setKey } from './rig';
import { GifEncoder } from '../gif';
import { WebPAnimator, canEncodeWebP } from '../webp';
import { Mp4Writer, canEncodeMp4 } from '../mp4';
import { readZip, writeZip } from '../zip';
import { installTips } from '../ui';

// ---------- helpers ----------
type Kid = Node | string | null | false | undefined;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Record<string, any> | null, ...kids: Kid[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.setAttribute('style', v);
    else if (k.startsWith('on')) (el as any)[k] = v;
    else if (k in el) (el as any)[k] = v;
    else el.setAttribute(k, String(v));
  }
  for (const c of kids) if (c !== null && c !== false && c !== undefined) el.append(c instanceof Node ? c : document.createTextNode(c));
  return el;
}
const sleep = (ms = 0) => new Promise((r) => setTimeout(r, ms));
let toastT = 0;
function toast(msg: string, err = false) {
  const t = document.getElementById('toast')!;
  t.textContent = msg; t.className = 'show' + (err ? ' err' : '');
  clearTimeout(toastT); toastT = window.setTimeout(() => (t.className = ''), err ? 5200 : 2600);
}
function modal(build: (close: () => void) => Node[]) {
  const m = document.getElementById('modal')!, card = document.getElementById('modalCard')!;
  const close = () => { m.hidden = true; card.replaceChildren(); };
  card.replaceChildren(...build(close)); m.hidden = false;
  m.onclick = (e) => { if (e.target === m) close(); };
}
function download(blob: Blob, name: string) {
  const a = h('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
async function share(blob: Blob, name: string) {
  const file = new File([blob], name, { type: blob.type });
  if ((navigator as any).canShare?.({ files: [file] })) { try { await navigator.share({ files: [file], title: name }); } catch { /* cancelled */ } }
  else download(blob, name);
}
const uid = () => Math.random().toString(36).slice(2, 9);
const safeName = (s: string) => s.replace(/[^\w\- ]+/g, '').trim() || 'animation';

// ---------- storage (IndexedDB: autosave + recent projects) ----------
interface Saved { id: string; name: string; date: number; json: string; files: Record<string, Blob>; thumb?: Blob; }
function idb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => { const r = indexedDB.open('rigdesk-anim', 1); r.onupgradeneeded = () => r.result.createObjectStore('projects', { keyPath: 'id' }); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}
async function dbDo<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await idb();
  return new Promise<T>((res, rej) => { const t = db.transaction('projects', mode); const q = fn(t.objectStore('projects')); t.oncomplete = () => { res(q.result); db.close(); }; t.onerror = () => { rej(t.error); db.close(); }; });
}

// ---------- DOM ----------
document.getElementById('app')?.remove();
const root = h('div', { id: 'anim' });
document.body.prepend(root);
const canvas = h('canvas', { id: 'animGl' });
const overlay = h('canvas', { id: 'animOverlay' });
const stage = h('section', { id: 'stage', class: 'bg-checker' }, canvas, overlay);
const empty = h('div', { id: 'empty' });
stage.append(empty);
const fullBtn = h('button', { class: 'hbtn' }, 'Full view');
const bgBtn = h('button', { class: 'hbtn' }, 'BG');
const toolChip = h('div', { class: 'toolchips' });
stage.append(h('div', { class: 'hud hud-top' }, toolChip), h('div', { class: 'hud' }, h('button', { class: 'hbtn', onclick: () => fit() }, 'Fit'), bgBtn, fullBtn));

// timeline (under the stage)
const tlPlay = h('button', { class: 'btn small' }, 'Pause');
const tlTime = h('span', { class: 'mono tl-time' });
const tlRec = h('button', { class: 'btn small rec', title: 'When on, moving or rotating on the stage creates keyframes at the playhead' }, '● Record');
const tlKey = h('button', { class: 'btn small', title: 'Key all values of the selected layer/bone at the playhead' }, '◆ Key');
const tlDel = h('button', { class: 'btn small danger', title: 'Delete the selected keyframe' }, 'Delete key');
const tlEase = h('select', { class: 'tl-ease', title: 'Easing from the selected key to the next' }, ...[['smooth', 'Smooth'], ['linear', 'Linear'], ['step', 'Hold']].map(([v, tt]) => h('option', { value: v }, tt)));
const tlCanvas = h('canvas', { class: 'tl-canvas' });
const timeline = h('div', { id: 'timeline' }, h('div', { class: 'tl-bar' }, tlPlay, tlTime, tlRec, tlKey, tlDel, tlEase), tlCanvas);

const tabs = h('nav', { class: 'tabs' });
const bodies: Record<string, HTMLElement> = {};
const TABS: [string, string][] = [['layers', 'Layers'], ['bones', 'Bones'], ['motion', 'Motion'], ['template', 'Template'], ['export', 'Export'], ['project', 'Project']];
for (const [id, label] of TABS) {
  tabs.append(h('button', { 'data-tab': id, class: id === 'layers' ? 'on' : '', onclick: () => showTab(id) }, label));
  bodies[id] = h('div', { class: 'tab-body', hidden: id !== 'layers' });
}
const panel = h('aside', { id: 'panel' }, tabs, ...Object.values(bodies));
const nameLbl = h('div', { class: 'model-name' }, 'No illustration open');
const undoBtn = h('button', { class: 'btn', title: 'Undo (Ctrl+Z)', disabled: true }, 'Undo');
const header = h('header', { class: 'top' },
  h('button', { class: 'btn', onclick: () => { location.hash = ''; location.reload(); } }, 'Home'),
  h('div', { class: 'brand' }, h('img', { src: 'icon.svg', alt: '', width: 26, height: 26 }), h('span', null, 'Animate')),
  nameLbl,
  h('div', { class: 'top-actions' }, undoBtn, h('button', { class: 'btn primary', onclick: () => pickImport() }, 'Import'), h('button', { class: 'btn', onclick: () => showTab('export') }, 'Export')));
const work = h('div', { class: 'work' }, stage, timeline);
root.append(header, h('main', null, work, panel));
installTips(root);
let activeTab = 'layers';
function showTab(id: string) {
  activeTab = id;
  tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('on', (b as HTMLElement).dataset.tab === id));
  for (const [k, el] of Object.entries(bodies)) el.hidden = k !== id;
  if (id === 'bones') { if (tool === 'layer') tool = 'bone'; }
  else if (id === 'layers') tool = 'layer';
  renderTools();
  render[id]?.();
}

const fileIn = h('input', { type: 'file', accept: '.psd,.png,.webp,.jpg,.jpeg,.zip,.rigdesk,image/png,image/vnd.adobe.photoshop', multiple: true, hidden: true });
document.body.append(fileIn);
function pickImport() { fileIn.click(); }
fileIn.onchange = () => { const f = [...(fileIn.files || [])]; fileIn.value = ''; if (f.length) importFiles(f); };

// ---------- state ----------
let project: Project | null = null;
let projectId = '';
let blobs: Record<string, Blob> = {};
let selected: string | null = null;
let selKey: { prop: Prop; t: number } | null = null;
let renderer: AnimRenderer;
try { renderer = new AnimRenderer(canvas); } catch (e: any) { toast(e.message, true); throw e; }
let playing = true, t = 0, last = performance.now();
let recording = false;
let tool: 'layer' | 'bone' | 'bone-new' = 'layer';
const sim = new Sim();
const pointer = { x: 0, y: 0 };
const view = { ox: 0, oy: 0, scale: 1 };
const BGS = ['bg-checker', 'bg-white', 'bg-black', 'bg-green'];
let bgI = 0;
bgBtn.onclick = () => { stage.classList.remove(BGS[bgI]); bgI = (bgI + 1) % BGS.length; stage.classList.add(BGS[bgI]); };
fullBtn.onclick = () => { const on = document.body.classList.toggle('full'); fullBtn.textContent = on ? 'Show menus' : 'Full view'; };
tlPlay.onclick = () => { playing = !playing; tlPlay.textContent = playing ? 'Pause' : 'Play'; };
tlRec.onclick = () => { recording = !recording; tlRec.classList.toggle('on', recording); toast(recording ? 'Record on: moving or rotating on the stage adds keyframes' : 'Record off: moving or rotating changes the resting pose'); };
tlKey.onclick = () => { const l = sel(); if (!l || !project) { toast('Select a layer or bone first'); return; } keyAll(l); changed(); };
tlDel.onclick = () => {
  const l = sel();
  if (!l || !selKey || !l.keys?.[selKey.prop]) { toast('Tap a keyframe diamond first'); return; }
  const arr = l.keys[selKey.prop]!;
  const i = arr.findIndex((k) => Math.abs(k.t - selKey!.t) < 1e-3);
  if (i >= 0) arr.splice(i, 1);
  selKey = null; changed();
};
tlEase.onchange = () => { const l = sel(); const k = selKey && l?.keys?.[selKey.prop]?.find((x) => Math.abs(x.t - selKey!.t) < 1e-3); if (k) { k.ease = tlEase.value as Key['ease']; changed(); } };
const sel = () => project?.layers.find((x) => x.id === selected) || null;

/** Current value of a property at the playhead (keys or resting pose). */
function propNow(l: Layer, prop: Prop): number {
  const keys = l.keys?.[prop];
  if (keys?.length) return sampleKeys(keys, t, project!.loop, PROPS.find((p) => p.id === prop)!.def);
  if (prop === 'op') return 1;
  const b = l.base;
  if (!b) return prop === 'sx' || prop === 'sy' ? 1 : 0;
  return (b as any)[prop];
}
/** Set a property: as a keyframe when recording (or when it already has keys), otherwise as the resting pose. */
function setProp(l: Layer, prop: Prop, v: number) {
  if (recording || l.keys?.[prop]?.length) { setKey(l, prop, +t.toFixed(3), v); selKey = { prop, t: +t.toFixed(3) }; return; }
  if (prop === 'op') { l.opacity = v; return; }
  l.base = l.base || { x: 0, y: 0, rot: 0, sx: 1, sy: 1 };
  (l.base as any)[prop] = v;
}
function keyAll(l: Layer) { for (const p of PROPS) setKey(l, p.id, +t.toFixed(3), propNow(l, p.id)); toast(`Keyframe at ${t.toFixed(2)} s`); }

// ---------- undo ----------
const undoStack: string[] = [];
let lastSnap = '';
let snapT = 0;
function snapshotSoon() {
  clearTimeout(snapT);
  snapT = window.setTimeout(() => {
    if (!project) return;
    const cur = JSON.stringify(project);
    if (lastSnap && cur !== lastSnap) { undoStack.push(lastSnap); if (undoStack.length > 60) undoStack.shift(); }
    lastSnap = cur;
    undoBtn.disabled = !undoStack.length;
  }, 350);
}
function undo() {
  if (!project || !undoStack.length) return;
  clearTimeout(snapT);
  const prev = undoStack.pop()!;
  project = JSON.parse(prev);
  lastSnap = prev;
  undoBtn.disabled = !undoStack.length;
  sim.reset();
  renderAll(); autosave();
  toast('Undone');
}
undoBtn.onclick = undo;
window.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !(e.target as HTMLElement).closest('input,select,textarea')) { e.preventDefault(); undo(); } });

// ---------- import ----------
async function importFiles(files: File[]) {
  try {
    const f0 = files[0];
    if (files.length === 1 && /\.(zip|rigdesk)$/i.test(f0.name)) return await openProjectZip(f0);
    if (files.length === 1 && /\.psd$/i.test(f0.name)) return await importPsd(f0);
    if (files.every((f) => /\.(png|webp|jpe?g)$/i.test(f.name))) return await importImages(files);
    toast('Import a PSD, one or more PNG layers, or a saved .rigdesk project', true);
  } catch (e: any) { console.error(e); toast(e.message || String(e), true); }
}

async function imageDataToBlob(img: ImageData): Promise<Blob> {
  const c = new OffscreenCanvas(img.width, img.height);
  c.getContext('2d')!.putImageData(img, 0, 0);
  return c.convertToBlob({ type: 'image/png' });
}

async function importPsd(file: File) {
  toast('Reading PSD…');
  const psd = readPsd(await file.arrayBuffer());
  const layers: Layer[] = [];
  const files: Record<string, Blob> = {};
  const add = async (nodes: PsdNode[], parent: string | null) => {
    // PSD lists top -> bottom; we store bottom -> top
    for (const n of [...nodes].reverse()) {
      const id = uid();
      if (n.isGroup) {
        const g: Layer = { id, name: n.name, parent, isGroup: true, x: 0, y: 0, w: 0, h: 0, opacity: n.opacity, visible: n.visible, clip: false, blend: 'normal', pivot: { x: 0, y: 0 }, depth: 0, behaviors: [] };
        layers.push(g);
        await add(n.children, id);
        const kids = layers.filter((l) => isInside(layers, l, id) && !l.isGroup);
        if (!kids.length) { layers.splice(layers.indexOf(g), 1); continue; }
        const x0 = Math.min(...kids.map((k) => k.x)), y0 = Math.min(...kids.map((k) => k.y));
        const x1 = Math.max(...kids.map((k) => k.x + k.w)), y1 = Math.max(...kids.map((k) => k.y + k.h));
        Object.assign(g, { x: x0, y: y0, w: x1 - x0, h: y1 - y0, pivot: { x: (x0 + x1) / 2, y: y1 } });
      } else {
        if (!n.pixels || n.width <= 0 || n.height <= 0) continue;
        files[id] = await imageDataToBlob(n.pixels);
        layers.push({ id, name: n.name, parent, isGroup: false, x: n.left, y: n.top, w: n.width, h: n.height, opacity: n.opacity, visible: n.visible, clip: n.clip, blend: n.blend, pivot: { x: n.left + n.width / 2, y: n.top + n.height / 2 }, depth: 0, behaviors: [] });
      }
    }
  };
  await add(psd.root, null);
  if (!layers.some((l) => !l.isGroup)) throw new Error('No visible pixels found in this PSD');
  const p: Project = { version: 1, name: file.name.replace(/\.psd$/i, ''), width: psd.width, height: psd.height, loop: 2, blinks: [0.6], lookMode: 'wander', lookAmount: 1.2, template: 'idle', layers };
  applyTemplate(p, psd.width <= 1200 && psd.width === psd.height ? 'bounce' : 'idle');
  await loadProject(p, files, uid());
  toast(`Imported ${layers.filter((l) => !l.isGroup).length} layers. Template "${TEMPLATES.find((x) => x.id === p.template)?.label}" applied.`);
}
function isInside(layers: Layer[], l: Layer, groupId: string): boolean {
  let q: Layer | undefined = l;
  while (q && q.parent) { if (q.parent === groupId) return true; q = layers.find((x) => x.id === q!.parent); }
  return false;
}

async function importImages(files: File[]) {
  const layers: Layer[] = [];
  const out: Record<string, Blob> = {};
  let W = 0, H = 0;
  const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  for (const f of sorted) {
    const bmp = await createImageBitmap(f);
    W = Math.max(W, bmp.width); H = Math.max(H, bmp.height);
    // trim empty edges so the layer is a tight rectangle
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = c.getContext('2d')!;
    ctx.drawImage(bmp, 0, 0);
    const d = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
    let x0 = bmp.width, y0 = bmp.height, x1 = -1, y1 = -1;
    for (let y = 0; y < bmp.height; y++) for (let x = 0; x < bmp.width; x++) if (d[(y * bmp.width + x) * 4 + 3] > 2) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (x1 < 0) continue;
    const w = x1 - x0 + 1, hh = y1 - y0 + 1;
    const cc = new OffscreenCanvas(w, hh);
    cc.getContext('2d')!.drawImage(bmp, x0, y0, w, hh, 0, 0, w, hh);
    const id = uid();
    out[id] = await cc.convertToBlob({ type: 'image/png' });
    layers.push({ id, name: f.name.replace(/\.\w+$/, ''), parent: null, isGroup: false, x: x0, y: y0, w, h: hh, opacity: 1, visible: true, clip: false, blend: 'normal', pivot: { x: x0 + w / 2, y: y0 + hh / 2 }, depth: 0, behaviors: [] });
  }
  if (!layers.length) throw new Error('These images are empty');
  const p: Project = { version: 1, name: sorted[0].name.replace(/\.\w+$/, ''), width: W, height: H, loop: 2, blinks: [0.6], lookMode: 'none', lookAmount: 1.2, template: 'bounce', layers };
  applyTemplate(p, 'bounce');
  await loadProject(p, out, uid());
  toast(layers.length === 1 ? 'One picture: it can bounce, wobble, float or spin. For hair and blinking, import a layered PSD.' : `Imported ${layers.length} layers`);
}

async function loadProject(p: Project, files: Record<string, Blob>, id: string) {
  renderer.clear();
  for (const l of p.layers) if (!l.isGroup && files[l.id]) await renderer.setImage(l.id, files[l.id]);
  project = p; blobs = files; projectId = id; selected = null; t = 0; selKey = null;
  sim.reset(); undoStack.length = 0; lastSnap = JSON.stringify(p); undoBtn.disabled = true;
  nameLbl.textContent = p.name;
  empty.hidden = true;
  fit();
  renderAll();
  autosave();
}

// ---------- save / open ----------
async function projectZip(): Promise<Blob> {
  const p = project!;
  const enc = new TextEncoder();
  const entries = [{ path: 'project.json', data: enc.encode(JSON.stringify(p, null, 1)) }];
  for (const l of p.layers) if (blobs[l.id]) entries.push({ path: `layers/${l.id}.png`, data: new Uint8Array(await blobs[l.id].arrayBuffer()) });
  return writeZip(entries);
}
async function openProjectZip(file: Blob) {
  const entries = await readZip(await file.arrayBuffer());
  const pj = entries.find((e) => e.path.endsWith('project.json'));
  if (!pj) throw new Error('Not a Rig Desk animation project');
  const p = JSON.parse(new TextDecoder().decode(pj.data)) as Project;
  const files: Record<string, Blob> = {};
  for (const e of entries) { const m = e.path.match(/layers\/(.+)\.png$/); if (m) files[m[1]] = new Blob([e.data as BlobPart], { type: 'image/png' }); }
  await loadProject(p, files, uid());
  toast(`Opened ${p.name}`);
}
let saveT = 0;
function autosave() {
  clearTimeout(saveT);
  saveT = window.setTimeout(async () => {
    if (!project) return;
    try {
      const rec: Saved = { id: projectId, name: project.name, date: Date.now(), json: JSON.stringify(project), files: blobs, thumb: await thumb() };
      await dbDo('readwrite', (s) => s.put(rec));
      const all = (await dbDo('readonly', (s) => s.getAll())) as Saved[];
      for (const old of all.sort((a, b) => b.date - a.date).slice(12)) await dbDo('readwrite', (s) => s.delete(old.id));
    } catch { /* storage off */ }
  }, 1500);
}
async function thumb(): Promise<Blob | undefined> {
  try { const c = new OffscreenCanvas(160, 160); const ctx = c.getContext('2d')!; const k = Math.min(160 / canvas.width, 160 / canvas.height); ctx.drawImage(canvas, 0, 0, canvas.width * k, canvas.height * k); return await c.convertToBlob({ type: 'image/png' }); } catch { return undefined; }
}
async function showStart() {
  empty.hidden = false;
  let items: Saved[] = [];
  try { items = ((await dbDo('readonly', (s) => s.getAll())) as Saved[]).sort((a, b) => b.date - a.date); } catch { /* none */ }
  const list = h('div', { class: 'recent-grid' });
  for (const it of items) {
    const img = it.thumb ? h('img', { src: URL.createObjectURL(it.thumb), alt: '' }) : h('div', { class: 'thumb-empty' });
    list.append(h('button', { class: 'recent-card', onclick: async () => { await loadProject(JSON.parse(it.json), it.files, it.id); } }, img, h('span', null, it.name),
      h('small', null, new Date(it.date).toLocaleDateString())));
  }
  empty.replaceChildren(h('div', { class: 'empty-card' },
    h('h1', null, 'Animate your illustration'),
    h('p', null, 'Import a layered PSD from Clip Studio (or PNG layers). Rig Desk reads the layer names, adds breathing, hair sway, blinking and more, then you fine-tune and export a looping GIF, WebP or MP4.'),
    h('div', { class: 'row wrap' }, h('button', { class: 'btn primary', onclick: pickImport }, 'Import PSD or PNG'), h('button', { class: 'btn', onclick: () => showNaming() }, 'Layer naming guide')),
    items.length ? h('h2', null, 'Recent') : null, items.length ? list : null));
}
function showNaming() {
  const rows: [string, string][] = [
    ['hair, rambut, ponytail, braid', 'Bends from the top like a strand'],
    ['front hair / bangs / poni', 'Bends softly, moves most when looking around'],
    ['back hair', 'Bends, moves opposite when looking around'],
    ['ahoge', 'Bouncy bend from the bottom'],
    ['ear, tail, ribbon, skirt, scarf, earring', 'Sway or bend from where they attach'],
    ['eye (group with white, iris, lashes)', 'Blinks as a whole'],
    ['eye closed / blink', 'Shown only while blinking (open eyes hide)'],
    ['iris, pupil, highlight', 'Follows the look direction'],
    ['head', 'Small tilt from the neck'],
    ['body, torso, shirt', 'Breathes'],
    ['mouth (group of mouth shapes)', 'Talk template cycles them'],
    ['background, bg', 'Stays still'],
  ];
  modal((close) => [h('h3', null, 'Layer names the templates understand'),
    h('p', { class: 'muted' }, 'English or Indonesian, upper or lower case, anywhere in the name. Groups count too: a layer inside a "hair" group is treated as hair.'),
    h('table', { class: 'pt' }, ...rows.map(([a, b]) => h('tr', null, h('td', null, h('strong', null, a)), h('td', null, b)))),
    h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { class: 'btn primary', onclick: close }, 'Close'))]);
}

// ---------- view & drawing ----------
function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.round(stage.clientWidth * dpr), hh = Math.round(stage.clientHeight * dpr);
  for (const c of [canvas, overlay]) if (c.width !== w || c.height !== hh) { c.width = w; c.height = hh; }
  const tw = Math.round(tlCanvas.clientWidth * dpr), th = Math.round(tlCanvas.clientHeight * dpr);
  if (tlCanvas.width !== tw || tlCanvas.height !== th) { tlCanvas.width = tw; tlCanvas.height = th; }
}
new ResizeObserver(() => resize()).observe(stage);
new ResizeObserver(() => resize()).observe(tlCanvas);
function fit() {
  if (!project) return;
  const W = stage.clientWidth, H = stage.clientHeight;
  view.scale = Math.min(W / project.width, H / project.height) * 0.9;
  view.ox = (W - project.width * view.scale) / 2;
  view.oy = (H - project.height * view.scale) / 2;
}
const toScreen = (x: number, y: number) => ({ x: x * view.scale + view.ox, y: y * view.scale + view.oy });
const toCanvas = (sx: number, sy: number) => ({ x: (sx - view.ox) / view.scale, y: (sy - view.oy) / view.scale });
const IDM: Mat = [1, 0, 0, 1, 0, 0];

let pose: ReturnType<typeof evaluate> | null = null;
let dragging = false;
function frame(now: number) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.1, (now - last) / 1000); last = now;
  if (!project || exporting) return;
  const advance = playing && !dragging;
  if (advance) t = (t + dt) % project.loop;
  pose = evaluate(project, t, pointer, sim, advance ? dt : 0);
  const W = stage.clientWidth, H = stage.clientHeight;
  renderer.draw(project, pose, { sx: (2 * view.scale) / W, sy: (-2 * view.scale) / H, ox: (2 * view.ox) / W - 1, oy: 1 - (2 * view.oy) / H });
  drawOverlay();
  drawTimeline();
}
requestAnimationFrame(frame);

function worldOf(l: Layer): Mat { return pose?.world.get(l.id) || IDM; }
function parentWorld(l: Layer): Mat { return (l.parent && pose?.world.get(l.parent)) || IDM; }
function pivotWorld(l: Layer) { return apply(parentWorld(l), l.pivot.x, l.pivot.y); }
function posedBox(l: Layer) { const m = worldOf(l); return [apply(m, l.x, l.y), apply(m, l.x + l.w, l.y), apply(m, l.x + l.w, l.y + l.h), apply(m, l.x, l.y + l.h)].map((q) => toScreen(q.x, q.y)); }
function rotHandle(l: Layer) {
  const b = posedBox(l);
  const top = { x: (b[0].x + b[1].x) / 2, y: (b[0].y + b[1].y) / 2 };
  const c = { x: (b[0].x + b[2].x) / 2, y: (b[0].y + b[2].y) / 2 };
  const len = Math.hypot(top.x - c.x, top.y - c.y) || 1;
  return { x: top.x + ((top.x - c.x) / len) * 34, y: top.y + ((top.y - c.y) / len) * 34 };
}
function boneEnds(b: Layer) {
  const m = worldOf(b), tl = boneTail(b);
  const h0 = apply(m, b.pivot.x, b.pivot.y), h1 = apply(m, tl.x, tl.y);
  return { head: toScreen(h0.x, h0.y), tail: toScreen(h1.x, h1.y) };
}

function drawOverlay() {
  const ctx = overlay.getContext('2d')!;
  const dpr = overlay.width / Math.max(1, stage.clientWidth);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, overlay.width, overlay.height);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (!project || !pose) return;
  const a = toScreen(0, 0), b = toScreen(project.width, project.height);
  ctx.strokeStyle = 'rgba(255,255,255,.18)'; ctx.lineWidth = 1; ctx.setLineDash([4, 4]); ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y); ctx.setLineDash([]);
  // bones
  const boneMode = tool !== 'layer';
  for (const bn of project.layers.filter(isBone)) {
    const { head, tail } = boneEnds(bn);
    const dx = tail.x - head.x, dy = tail.y - head.y, L = Math.hypot(dx, dy) || 1;
    const nx = -dy / L, ny = dx / L, wdt = Math.min(10, L * 0.15);
    const on = bn.id === selected;
    ctx.globalAlpha = boneMode ? 1 : 0.35;
    ctx.fillStyle = on ? 'rgba(244,210,60,.85)' : bn.physics?.on ? 'rgba(95,211,141,.7)' : 'rgba(154,208,255,.7)';
    ctx.strokeStyle = '#111'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(head.x, head.y); ctx.lineTo(head.x + dx * 0.2 + nx * wdt, head.y + dy * 0.2 + ny * wdt); ctx.lineTo(tail.x, tail.y); ctx.lineTo(head.x + dx * 0.2 - nx * wdt, head.y + dy * 0.2 - ny * wdt); ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.beginPath(); ctx.arc(head.x, head.y, 5, 0, 7); ctx.fill(); ctx.stroke();
    if (on && boneMode) { ctx.beginPath(); ctx.arc(tail.x, tail.y, 8, 0, 7); ctx.strokeStyle = '#f4d23c'; ctx.lineWidth = 2; ctx.stroke(); }
    ctx.globalAlpha = 1;
  }
  if (newBone) {
    const p0 = toScreen(newBone.x0, newBone.y0), p1 = toScreen(newBone.x1, newBone.y1);
    ctx.strokeStyle = '#f4d23c'; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(p0.x, p0.y); ctx.lineTo(p1.x, p1.y); ctx.stroke();
  }
  const l = sel();
  if (!l || isBone(l) || l.isGroup && !l.w) return;
  const pts = posedBox(l);
  ctx.strokeStyle = '#f4d23c'; ctx.lineWidth = 1.5; ctx.beginPath(); pts.forEach((q, i) => (i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y))); ctx.closePath(); ctx.stroke();
  if (tool === 'layer') {
    const rh = rotHandle(l);
    const topMid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
    ctx.beginPath(); ctx.moveTo(topMid.x, topMid.y); ctx.lineTo(rh.x, rh.y); ctx.stroke();
    ctx.fillStyle = '#1e2024'; ctx.beginPath(); ctx.arc(rh.x, rh.y, 9, 0, 7); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#f4d23c'; ctx.font = '12px system-ui'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('⟳', rh.x, rh.y + 1);
  }
  const pw = pivotWorld(l), pv = toScreen(pw.x, pw.y);
  ctx.fillStyle = '#f4d23c'; ctx.strokeStyle = '#1b1a12'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.arc(pv.x, pv.y, 8, 0, 7); ctx.fill(); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(pv.x - 14, pv.y); ctx.lineTo(pv.x + 14, pv.y); ctx.moveTo(pv.x, pv.y - 14); ctx.lineTo(pv.x, pv.y + 14); ctx.strokeStyle = '#f4d23c'; ctx.lineWidth = 1.5; ctx.stroke();
}

// ---------- timeline ----------
const TL = { label: 76, ruler: 16, row: 16 };
function tlRowH() { return Math.max(12, (tlCanvas.clientHeight - TL.ruler) / PROPS.length); }
function tlX(tt: number) { return TL.label + (tt / project!.loop) * (tlCanvas.clientWidth - TL.label - 10); }
function tlT(x: number) { return Math.max(0, Math.min(project!.loop, ((x - TL.label) / (tlCanvas.clientWidth - TL.label - 10)) * project!.loop)); }
function drawTimeline() {
  const c = tlCanvas, ctx = c.getContext('2d')!;
  const dpr = c.width / Math.max(1, c.clientWidth);
  ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, c.width, c.height); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (!project) return;
  const W = c.clientWidth, H = c.clientHeight;
  tlTime.textContent = `${t.toFixed(2)} / ${project.loop.toFixed(1)} s`;
  ctx.font = '11px system-ui'; ctx.textBaseline = 'middle';
  // ruler
  ctx.fillStyle = '#9a9ca3';
  const step = project.loop > 6 ? 1 : 0.5;
  for (let s = 0; s <= project.loop + 1e-6; s += step) { const x = tlX(s); ctx.fillRect(x, 0, 1, 6); ctx.fillText(s.toFixed(step < 1 ? 1 : 0), x + 3, 8); }
  const l = sel();
  PROPS.forEach((p, i) => {
    const y = TL.ruler + i * tlRowH();
    ctx.fillStyle = i % 2 ? '#22252b' : '#1c1e23'; ctx.fillRect(0, y, W, tlRowH());
    ctx.fillStyle = l?.keys?.[p.id]?.length ? '#ece9e1' : '#6b6e75'; ctx.textAlign = 'left'; ctx.fillText(p.label, 6, y + tlRowH() / 2);
    for (const k of l?.keys?.[p.id] || []) {
      const x = tlX(k.t), cy = y + tlRowH() / 2, on = selKey && selKey.prop === p.id && Math.abs(selKey.t - k.t) < 1e-3;
      ctx.fillStyle = on ? '#f4d23c' : '#9ad0ff';
      ctx.beginPath(); ctx.moveTo(x, cy - 5); ctx.lineTo(x + 5, cy); ctx.lineTo(x, cy + 5); ctx.lineTo(x - 5, cy); ctx.closePath(); ctx.fill();
    }
  });
  if (!l) { ctx.fillStyle = '#9a9ca3'; ctx.textAlign = 'center'; ctx.fillText('Select a layer or bone to see its keyframes', (W + TL.label) / 2, TL.ruler + 3 * tlRowH()); }
  const px = tlX(t);
  ctx.fillStyle = '#ff6b5e'; ctx.fillRect(px - 0.75, 0, 1.5, H);
}
let tlDrag: { mode: 'scrub' | 'key'; prop?: Prop; key?: Key } | null = null;
tlCanvas.addEventListener('pointerdown', (e) => {
  if (!project) return;
  tlCanvas.setPointerCapture(e.pointerId);
  const r = tlCanvas.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
  const l = sel();
  const row = Math.floor((y - TL.ruler) / tlRowH());
  const prop = PROPS[row]?.id;
  if (l && prop && x > TL.label) {
    const k = (l.keys?.[prop] || []).find((kk) => Math.abs(tlX(kk.t) - x) < 9);
    if (k) { selKey = { prop, t: k.t }; tlEase.value = k.ease; t = k.t; playing = false; tlPlay.textContent = 'Play'; tlDrag = { mode: 'key', prop, key: k }; return; }
  }
  if (x > TL.label) { t = tlT(x); playing = false; tlPlay.textContent = 'Play'; tlDrag = { mode: 'scrub' }; }
});
tlCanvas.addEventListener('pointermove', (e) => {
  if (!tlDrag || !project) return;
  const r = tlCanvas.getBoundingClientRect(), x = e.clientX - r.left;
  const nt = +(Math.round(tlT(x) * 24) / 24).toFixed(3); // snap to 1/24 s
  if (tlDrag.mode === 'scrub') t = tlT(x);
  else if (tlDrag.key && tlDrag.prop) {
    const l = sel(); const arr = l?.keys?.[tlDrag.prop];
    if (arr && !arr.some((k) => k !== tlDrag!.key && Math.abs(k.t - nt) < 1e-3)) { tlDrag.key.t = Math.min(project.loop - 1 / 48, nt); arr.sort((a, b) => a.t - b.t); selKey = { prop: tlDrag.prop, t: tlDrag.key.t }; t = tlDrag.key.t; }
  }
});
tlCanvas.addEventListener('pointerup', () => { if (tlDrag?.mode === 'key') changed(); tlDrag = null; });

// ---------- stage pointer: select, move, rotate, pivot, bones, look, pan, pinch ----------
const pts = new Map<number, { x: number; y: number }>();
let pinch: { d: number; cx: number; cy: number } | null = null;
let lastTap = 0, wasPinch = false;
let act: null | { kind: 'move' | 'rotate' | 'pivot' | 'bone-rot' | 'bone-head' | 'bone-new'; l?: Layer; start: { x: number; y: number }; v0: Record<string, number> } = null;
let newBone: { x0: number; y0: number; x1: number; y1: number } | null = null;
const loc = (e: PointerEvent) => { const r = stage.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
const near = (a: { x: number; y: number }, b: { x: number; y: number }, d: number) => Math.hypot(a.x - b.x, a.y - b.y) < d;
function inPoly(p: { x: number; y: number }, poly: { x: number; y: number }[]) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) if ((poly[i].y > p.y) !== (poly[j].y > p.y) && p.x < ((poly[j].x - poly[i].x) * (p.y - poly[i].y)) / (poly[j].y - poly[i].y) + poly[i].x) c = !c;
  return c;
}
function segDist(p: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }) {
  const vx = b.x - a.x, vy = b.y - a.y, L2 = vx * vx + vy * vy || 1;
  const u = Math.max(0, Math.min(1, ((p.x - a.x) * vx + (p.y - a.y) * vy) / L2));
  return Math.hypot(p.x - (a.x + vx * u), p.y - (a.y + vy * u));
}
function pickLayer(p: { x: number; y: number }): Layer | null {
  if (!project) return null;
  const draws = project.layers.filter((l) => !l.isGroup && !isBone(l) && (pose?.alpha.get(l.id) ?? 0) > 0.05);
  for (let i = draws.length - 1; i >= 0; i--) if (inPoly(p, posedBox(draws[i]))) return draws[i];
  return null;
}
function pickBone(p: { x: number; y: number }): Layer | null {
  if (!project) return null;
  let best: Layer | null = null, bd = 16;
  for (const b of project.layers.filter(isBone)) { const { head, tail } = boneEnds(b); const d = segDist(p, head, tail); if (d < bd) { bd = d; best = b; } }
  return best;
}
function select(id: string | null) { selected = id; selKey = null; render.layers(); render.bones(); render.motion(); }

stage.addEventListener('pointerdown', (e) => {
  if ((e.target as HTMLElement).closest('.hud, #empty')) return;
  stage.setPointerCapture(e.pointerId);
  const p = loc(e);
  pts.set(e.pointerId, p);
  if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 }; wasPinch = true; act = null; newBone = null; dragging = false; return; }
  if (!project || e.button !== 0) return;
  const l = sel();
  const c = toCanvas(p.x, p.y);
  if (tool === 'bone-new') {
    // start the new bone at the selected bone's tip if the finger is close to it
    let x0 = c.x, y0 = c.y;
    if (l && isBone(l)) { const { tail } = boneEnds(l); if (near(p, tail, 24)) { const q = toCanvas(tail.x, tail.y); x0 = q.x; y0 = q.y; } }
    newBone = { x0, y0, x1: c.x, y1: c.y }; act = { kind: 'bone-new', start: p, v0: {} }; dragging = true; return;
  }
  if (tool === 'bone') {
    if (l && isBone(l)) {
      const { head, tail } = boneEnds(l);
      if (near(p, tail, 22)) { act = { kind: 'bone-rot', l, start: p, v0: { rot: propNow(l, 'rot'), angle: l.angle || 0, len: l.len || 60 } }; dragging = true; return; }
      if (near(p, head, 18)) { act = { kind: 'bone-head', l, start: p, v0: { x: propNow(l, 'x'), y: propNow(l, 'y'), px: l.pivot.x, py: l.pivot.y } }; dragging = true; return; }
    }
    const b = pickBone(p);
    if (b) { select(b.id); return; }
  } else if (l && !isBone(l) && !pickParentFor) {
    if (near(p, rotHandle(l), 20)) { act = { kind: 'rotate', l, start: p, v0: { rot: propNow(l, 'rot') } }; dragging = true; return; }
    const pw = pivotWorld(l), pv = toScreen(pw.x, pw.y);
    if (near(p, pv, 20)) { act = { kind: 'pivot', l, start: p, v0: { x: l.pivot.x, y: l.pivot.y } }; dragging = true; return; }
    if (inPoly(p, posedBox(l))) { act = { kind: 'move', l, start: p, v0: { x: propNow(l, 'x'), y: propNow(l, 'y'), lx: l.x, ly: l.y, px: l.pivot.x, py: l.pivot.y } }; dragging = true; return; }
  }
  if (pickParentFor) { const hit = pickBone(p) || pickLayer(p); if (hit && hit.id !== pickParentFor) { tryPickParent(hit); return; } }
  if (tool === 'layer') { const hit = pickLayer(p); if (hit) { select(hit.id); return; } }
  const now = performance.now();
  if (now - lastTap < 300) { fit(); lastTap = 0; } else lastTap = now;
  setPointer(p);
});
stage.addEventListener('pointermove', (e) => {
  if (!pts.has(e.pointerId)) return;
  const prev = pts.get(e.pointerId)!, p = loc(e);
  pts.set(e.pointerId, p);
  if (Math.hypot(p.x - prev.x, p.y - prev.y) > 3) lastTap = 0;
  if (pts.size === 2 && pinch) {
    const [a, b] = [...pts.values()];
    const n = { d: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
    zoomAt(n.cx, n.cy, n.d / Math.max(1, pinch.d));
    view.ox += n.cx - pinch.cx; view.oy += n.cy - pinch.cy; pinch = n;
    return;
  }
  if (pts.size !== 1) return;
  if (e.pointerType === 'mouse' && e.buttons & 6) { view.ox += p.x - prev.x; view.oy += p.y - prev.y; return; }
  if (!act) { if (!wasPinch) setPointer(p); return; }
  const l = act.l!;
  const c = toCanvas(p.x, p.y), c0 = toCanvas(act.start.x, act.start.y);
  if (act.kind === 'bone-new' && newBone) { newBone.x1 = c.x; newBone.y1 = c.y; return; }
  if (act.kind === 'pivot') {
    const q = apply(inv(parentWorld(l)), c.x, c.y);
    l.pivot = { x: Math.round(q.x), y: Math.round(q.y) };
    syncPivotInputs();
    return;
  }
  if (act.kind === 'move' || act.kind === 'bone-head') {
    // screen drag -> parent space
    const pm = parentWorld(l), ip = inv(pm);
    const d0 = apply(ip, c0.x, c0.y), d1 = apply(ip, c.x, c.y);
    const dx = d1.x - d0.x, dy = d1.y - d0.y;
    if (act.kind === 'bone-head' && !recording) { l.pivot = { x: act.v0.px + dx, y: act.v0.py + dy }; }
    else { setProp(l, 'x', Math.round(act.v0.x + dx)); setProp(l, 'y', Math.round(act.v0.y + dy)); }
    render.motionValues?.();
    return;
  }
  if (act.kind === 'rotate' || act.kind === 'bone-rot') {
    const pw = act.kind === 'bone-rot' ? boneEnds(l).head : (() => { const q = pivotWorld(l); return toScreen(q.x, q.y); })();
    const a0 = Math.atan2(act.start.y - pw.y, act.start.x - pw.x), a1 = Math.atan2(p.y - pw.y, p.x - pw.x);
    let d = ((a1 - a0) * 180) / Math.PI; if (d > 180) d -= 360; if (d < -180) d += 360;
    if (act.kind === 'bone-rot' && !recording) {
      // setup pose: drag the tip to change the bone's resting direction and length
      const pm = parentWorld(l), ip = inv(pm);
      const tip = apply(ip, c.x, c.y);
      l.angle = Math.atan2(tip.y - l.pivot.y, tip.x - l.pivot.x);
      l.len = Math.max(8, Math.hypot(tip.x - l.pivot.x, tip.y - l.pivot.y));
    } else setProp(l, 'rot', +(act.v0.rot + d).toFixed(1));
    render.motionValues?.();
  }
});
const up = (e: PointerEvent) => {
  pts.delete(e.pointerId);
  if (pts.size < 2) pinch = null;
  if (pts.size) return;
  if (act?.kind === 'bone-new' && newBone && project) {
    const len = Math.hypot(newBone.x1 - newBone.x0, newBone.y1 - newBone.y0);
    if (len > 6 / view.scale) {
      const par = sel() && isBone(sel()!) ? sel()! : null;
      const n = project.layers.filter(isBone).length + 1;
      const b: Layer = { id: uid(), name: `bone ${n}`, parent: par?.id || null, isGroup: false, kind: 'bone', x: newBone.x0, y: newBone.y0, w: 0, h: 0, opacity: 1, visible: true, clip: false, blend: 'normal', pivot: { x: newBone.x0, y: newBone.y0 }, depth: 0, behaviors: [], angle: Math.atan2(newBone.y1 - newBone.y0, newBone.x1 - newBone.x0), len };
      if (par) { const ip = inv(worldOf(par)); const h0 = apply(ip, newBone.x0, newBone.y0), h1 = apply(ip, newBone.x1, newBone.y1); b.pivot = h0; b.x = h0.x; b.y = h0.y; b.angle = Math.atan2(h1.y - h0.y, h1.x - h0.x); b.len = Math.hypot(h1.x - h0.x, h1.y - h0.y); }
      project.layers.push(b);
      select(b.id);
      changed();
    }
  } else if (act) changed();
  act = null; newBone = null; dragging = false; wasPinch = false; pointer.x = 0; pointer.y = 0;
};
stage.addEventListener('pointerup', up); stage.addEventListener('pointercancel', up);
stage.addEventListener('contextmenu', (e) => e.preventDefault());
stage.addEventListener('wheel', (e) => { e.preventDefault(); const r = stage.getBoundingClientRect(); zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0015)); }, { passive: false });
function zoomAt(sx: number, sy: number, k: number) {
  const ns = Math.min(40, Math.max(0.02, view.scale * k));
  view.ox = sx - ((sx - view.ox) * ns) / view.scale; view.oy = sy - ((sy - view.oy) * ns) / view.scale; view.scale = ns;
}
function setPointer(p: { x: number; y: number }) {
  if (!project) return;
  const c = toScreen(project.width / 2, project.height / 2);
  pointer.x = Math.max(-1, Math.min(1, (p.x - c.x) / (stage.clientWidth / 2)));
  pointer.y = Math.max(-1, Math.min(1, -(p.y - c.y) / (stage.clientHeight / 2)));
}
function renderTools() {
  toolChip.replaceChildren();
  if (!project) return;
  if (activeTab === 'bones' || tool !== 'layer') {
    toolChip.append(
      h('button', { class: 'hbtn' + (tool === 'bone' ? ' on' : ''), onclick: () => { tool = 'bone'; renderTools(); } }, 'Select / pose bone'),
      h('button', { class: 'hbtn' + (tool === 'bone-new' ? ' on' : ''), onclick: () => { tool = 'bone-new'; renderTools(); toast('Drag on the picture from the joint to the tip. A new bone becomes a child of the selected bone.'); } }, '+ Draw bone'));
  } else toolChip.append(h('span', { class: 'fps' }, 'Tap a layer to select · drag to move · ⟳ to rotate · yellow dot = anchor'));
}

// drag & drop files
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => { e.preventDefault(); const f = [...(e.dataTransfer?.files || [])]; if (f.length) importFiles(f); });

// ---------- panels ----------
const render: Record<string, () => void> = {
  layers: renderLayers, bones: renderBones, motion: renderMotion, template: renderTemplate, export: renderExport, project: renderProject,
};
function renderAll() { for (const k of ['layers', 'bones', 'motion', 'template', 'export', 'project']) render[k](); renderTools(); }
function changed() { autosave(); snapshotSoon(); }
const byId = (id: string | null) => (id ? project?.layers.find((x) => x.id === id) || null : null);
function descendants(id: string): Set<string> {
  const out = new Set<string>(); let grew = true;
  while (grew) { grew = false; for (const l of project!.layers) if (l.parent && (l.parent === id || out.has(l.parent)) && !out.has(l.id)) { out.add(l.id); grew = true; } }
  return out;
}
function depthOf(l: Layer) { let d = 0, q: Layer | null = l; while (q?.parent && d < 30) { d++; q = byId(q.parent); } return d; }
function rename(l: Layer) {
  const inp = h('input', { type: 'text', value: l.name });
  modal((close) => [h('h3', null, 'Rename'), inp, h('div', { class: 'row', style: 'margin-top:12px' },
    h('button', { class: 'btn primary', onclick: () => { l.name = inp.value.trim() || l.name; close(); changed(); renderAll(); } }, 'Save'), h('button', { class: 'btn', onclick: close }, 'Cancel'))]);
  setTimeout(() => { inp.focus(); inp.select(); }, 50);
}
function removeNode(l: Layer) {
  const p = project!;
  for (const x of p.layers) {
    if (x.parent === l.id) x.parent = l.parent;
    if (x.skin) x.skin = x.skin.filter((id) => id !== l.id);
  }
  p.layers.splice(p.layers.indexOf(l), 1);
  if (selected === l.id) selected = null;
  changed(); renderAll();
}
/** move an image one step up (+1) or down (-1) in drawing order */
function moveZ(l: Layer, dir: 1 | -1) {
  const arr = project!.layers;
  const draws = arr.filter((x) => !x.isGroup && !isBone(x));
  const i = draws.indexOf(l), j = i + dir;
  if (j < 0 || j >= draws.length) return;
  const other = draws[j];
  const ai = arr.indexOf(l), bi = arr.indexOf(other);
  arr[ai] = other; arr[bi] = l;
  changed(); renderLayers();
}
function parentOptions(l: Layer) {
  const banned = descendants(l.id); banned.add(l.id);
  return project!.layers.filter((x) => !banned.has(x.id));
}

// PNGTuber+ style: "Set parent", then tap the new parent (in the list or on the stage)
let pickParentFor: string | null = null;
const pickBanner = h('div', { class: 'pick-banner', hidden: true });
function startPickParent() {
  const l = sel();
  if (!l) { toast('Select the layer that should follow first'); return; }
  pickParentFor = l.id;
  pickBanner.hidden = false;
  pickBanner.replaceChildren(h('span', null, `Tap the new parent for "${l.name}" (a layer, folder or bone)`), h('button', { class: 'btn small', onclick: () => endPickParent() }, 'Cancel'));
  renderLayers();
}
function endPickParent() { pickParentFor = null; pickBanner.hidden = true; renderLayers(); }
/** returns true when the tap was used to choose a parent */
function tryPickParent(target: Layer | null): boolean {
  if (!pickParentFor || !project) return false;
  const child = byId(pickParentFor);
  pickParentFor = null; pickBanner.hidden = true;
  if (!child || !target) { renderLayers(); return true; }
  setParent(child, target);
  return true;
}
function setParent(child: Layer, target: Layer | null) {
  if (target && (target.id === child.id || descendants(child.id).has(target.id))) { toast("Can't: that would make a loop", true); renderLayers(); return; }
  child.parent = target ? target.id : null;
  if (target) child.skin = undefined;
  // keep folders tidy: a child sits right above its new parent's other children in the drawing order
  if (target && !isBone(target)) placeAbove(child, lastDescendantIndex(target));
  sim.reset(); changed(); renderAll();
  toast(target ? `${child.name} → follows ${target.name}` : `${child.name} is top level now`);
}
function blockOf(l: Layer): Layer[] {
  const d = descendants(l.id);
  return project!.layers.filter((x) => x.id === l.id || (d.has(x.id) && !isBone(x)));
}
function lastDescendantIndex(l: Layer): number {
  const arr = project!.layers, d = descendants(l.id);
  let idx = arr.indexOf(l);
  arr.forEach((x, i) => { if (d.has(x.id) && !isBone(x)) idx = Math.max(idx, i); });
  return idx;
}
/** move a layer (with its children) so it is drawn just above array index i */
function placeAbove(l: Layer, i: number) {
  const arr = project!.layers;
  const block = blockOf(l);
  const anchor = arr[i];
  for (const b of block) arr.splice(arr.indexOf(b), 1);
  const j = anchor && !block.includes(anchor) ? arr.indexOf(anchor) + 1 : Math.min(i, arr.length);
  arr.splice(j, 0, ...block);
}
function placeBelow(l: Layer, target: Layer) {
  const arr = project!.layers;
  const block = blockOf(l);
  if (block.includes(target)) return;
  for (const b of block) arr.splice(arr.indexOf(b), 1);
  const tb = blockOf(target);
  const first = Math.min(...tb.map((x) => arr.indexOf(x)));
  arr.splice(first, 0, ...block);
}

// Remix style: drag a row onto another row to make it the parent, or between rows to reorder
let rowDrag: { id: string; ghost: HTMLElement; target: HTMLElement | null; where: 'in' | 'above' | 'below' | null } | null = null;
function startRowDrag(e: PointerEvent, l: Layer, row: HTMLElement) {
  e.preventDefault(); e.stopPropagation();
  const ghost = h('div', { class: 'drag-ghost' }, l.name);
  document.body.append(ghost);
  rowDrag = { id: l.id, ghost, target: null, where: null };
  row.classList.add('dragging');
  const move = (ev: PointerEvent) => {
    if (!rowDrag) return;
    ghost.style.left = `${ev.clientX + 12}px`; ghost.style.top = `${ev.clientY + 8}px`;
    document.querySelectorAll('.drop-in,.drop-above,.drop-below').forEach((x) => x.classList.remove('drop-in', 'drop-above', 'drop-below'));
    const el = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest('.layer-row') as HTMLElement | null;
    const topZone = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest('.drop-top');
    rowDrag.target = el && el.dataset.id !== l.id ? el : null; rowDrag.where = null;
    if (topZone) { rowDrag.where = 'above'; (topZone as HTMLElement).classList.add('drop-above'); rowDrag.target = topZone as HTMLElement; return; }
    if (!rowDrag.target) return;
    const r = rowDrag.target.getBoundingClientRect(), y = (ev.clientY - r.top) / r.height;
    rowDrag.where = y < 0.28 ? 'above' : y > 0.72 ? 'below' : 'in';
    rowDrag.target.classList.add(`drop-${rowDrag.where}`);
  };
  const upFn = () => {
    window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', upFn); window.removeEventListener('pointercancel', upFn);
    ghost.remove(); row.classList.remove('dragging');
    const d = rowDrag; rowDrag = null;
    if (!d || !d.target || !d.where || !project) { renderLayers(); return; }
    const child = byId(d.id)!;
    if (d.target.classList.contains('drop-top')) { setParent(child, null); placeAbove(child, project.layers.length - 1); changed(); renderLayers(); return; }
    const target = byId(d.target.dataset.id || null);
    if (!target) { renderLayers(); return; }
    if (d.where === 'in') { setParent(child, target); return; }
    // reorder next to the target, as its sibling
    if (descendants(child.id).has(target.id)) { renderLayers(); return; }
    child.parent = target.parent; if (child.parent) child.skin = undefined;
    if (d.where === 'above') placeAbove(child, lastDescendantIndex(target)); else placeBelow(child, target);
    sim.reset(); changed(); renderAll();
  };
  window.addEventListener('pointermove', move); window.addEventListener('pointerup', upFn); window.addEventListener('pointercancel', upFn);
  move(e);
}

function renderLayers() {
  const b = bodies.layers; b.replaceChildren();
  if (!project) { b.append(h('p', { class: 'status' }, 'Import an illustration to see its layers.')); return; }
  const p = project;
  b.append(h('h2', null, 'Layers'), h('p', { class: 'note' }, 'Like PNGTuber Remix: any layer can be the parent of another, folders group layers, ↑↓ change which layer is in front. Tap a layer (here or on the stage) to select it; tap its name again to rename. Clip = only show where the layer below has paint.'));
  const l0 = sel();
  b.append(h('div', { class: 'row wrap' },
    h('button', { class: 'btn small', onclick: () => {
      const f: Layer = { id: uid(), name: 'folder', parent: l0 && !isBone(l0) ? l0.parent : null, isGroup: true, kind: 'folder', x: 0, y: 0, w: p.width, h: p.height, opacity: 1, visible: true, clip: false, blend: 'normal', pivot: { x: p.width / 2, y: p.height / 2 }, depth: 0, behaviors: [] };
      p.layers.push(f); if (l0 && !isBone(l0)) l0.parent = f.id; select(f.id); changed(); renderAll();
    } }, '+ Folder'),
    h('button', { class: 'btn small', disabled: !l0 || isBone(l0), onclick: () => l0 && rename(l0) }, 'Rename'),
    h('button', { class: 'btn small danger', disabled: !l0 || isBone(l0), onclick: () => l0 && removeNode(l0) }, 'Delete'),
    h('button', { class: 'btn small' + (pickParentFor ? ' primary' : ''), disabled: !l0, onclick: () => (pickParentFor ? endPickParent() : startPickParent()) }, 'Set parent'),
    h('button', { class: 'btn small', disabled: !l0 || !l0.parent, onclick: () => l0 && setParent(l0, null) }, 'Unparent')),
    pickBanner);
  // tree: children under their parent, siblings in front-to-back order
  const order = new Map(p.layers.map((l, i) => [l.id, i]));
  const rows: Layer[] = [];
  const walk = (parent: string | null, guard = 0) => {
    for (const l of p.layers.filter((x) => (x.parent || null) === parent && !isBone(x)).sort((a, c) => (order.get(c.id)! - order.get(a.id)!))) { rows.push(l); if (guard < 30) walk(l.id, guard + 1); }
  };
  walk(null);
  // layers parented to bones are listed under a "bones" heading at the end
  for (const bn of p.layers.filter(isBone)) walk(bn.id);
  const list = h('div', { class: 'layer-list' + (pickParentFor ? ' picking' : '') });
  list.append(h('div', { class: 'drop-top' }, 'Drop here = top level'));
  for (const l of rows) {
    const isImg = !l.isGroup;
    const tags = [l.behaviors.length ? l.behaviors.map((x) => BEHAVIORS.find((d) => d.type === x.type)?.label.split(' ')[0]).join('·') : '', l.keys && Object.values(l.keys).some((k) => k?.length) ? '◆' : '', l.physics?.on ? 'physics' : '', l.skin?.length ? 'mesh' : ''].filter(Boolean).join(' ');
    const par = byId(l.parent);
    const name = h('span', { class: 't' }, (l.isGroup ? '▾ ' : '') + l.name, par && isBone(par) ? h('small', { class: 'muted' }, ` → ${par.name}`) : null);
    const handle = h('span', { class: 'handle', title: 'Drag onto a layer or folder to make it the parent; drag between rows to reorder' }, '⠿');
    const row = h('div', { class: 'list-item layer-row' + (selected === l.id ? ' on' : '') + (pickParentFor === l.id ? ' picking-self' : ''), 'data-id': l.id, style: `padding-left:${4 + depthOf(l) * 14}px` }, handle, name, tags ? h('small', { class: 'tag' }, tags) : null);
    handle.addEventListener('pointerdown', (e) => startRowDrag(e, l, row));
    row.onclick = () => { if (tryPickParent(l)) return; if (selected === l.id) rename(l); else select(l.id); };
    if (isImg) {
      const clip = h('button', { class: 'mini' + (l.clip ? ' on' : ''), title: 'Clip to the layer below' }, 'Clip');
      clip.onclick = (e) => { e.stopPropagation(); l.clip = !l.clip; changed(); renderLayers(); };
      row.append(clip,
        h('button', { class: 'mini', title: 'Bring forward', onclick: (e: Event) => { e.stopPropagation(); moveZ(l, 1); } }, '↑'),
        h('button', { class: 'mini', title: 'Send backward', onclick: (e: Event) => { e.stopPropagation(); moveZ(l, -1); } }, '↓'));
    }
    const eye = h('button', { class: 'mini' + (l.visible ? ' on' : ''), title: 'Show / hide' }, l.visible ? 'On' : 'Off');
    eye.onclick = (e) => { e.stopPropagation(); l.visible = !l.visible; changed(); renderLayers(); };
    row.append(eye);
    list.append(row);
  }
  b.append(list);
}

function renderBones() {
  const b = bodies.bones; b.replaceChildren();
  if (!project) { b.append(h('p', { class: 'status' }, 'Import an illustration first.')); return; }
  const p = project;
  const bones = p.layers.filter(isBone);
  b.append(h('h2', null, 'Bones'), h('p', { class: 'note' }, 'Like Spine: tap "+ Draw bone" above the stage, then drag from a joint to the tip. With a bone selected, the next one you draw becomes its child (start near its tip to connect them). Then attach layers to bones (rigid) or bind a layer as a mesh to several bones so it bends. Record off = setting up the skeleton; Record on = posing it on the timeline.'));
  b.append(h('div', { class: 'row wrap' },
    h('button', { class: 'btn small' + (tool === 'bone-new' ? ' primary' : ''), onclick: () => { tool = tool === 'bone-new' ? 'bone' : 'bone-new'; renderTools(); renderBones(); } }, tool === 'bone-new' ? 'Drawing bones… (tap to stop)' : '+ Draw bone'),
    h('button', { class: 'btn small', disabled: !selected || !isBone(sel()!), onclick: () => select(null) }, 'Deselect (next bone = new root)')));
  if (!bones.length) { b.append(h('p', { class: 'status' }, 'No bones yet.')); return; }
  const rows: Layer[] = [];
  const walk = (list: Layer[], g = 0) => { for (const x of list) { if (rows.includes(x)) continue; rows.push(x); if (g < 30) walk(bones.filter((y) => y.parent === x.id), g + 1); } };
  walk(bones.filter((y) => !y.parent || !isBone(byId(y.parent) || ({} as Layer))));
  for (const x of rows) {
    const att = p.layers.filter((l) => l.parent === x.id && !isBone(l)).length + p.layers.filter((l) => l.skin?.includes(x.id)).length;
    const row = h('div', { class: 'list-item layer-row' + (selected === x.id ? ' on' : ''), style: `padding-left:${6 + depthOf(x) * 14}px`, onclick: () => { if (tryPickParent(x)) return; if (selected === x.id) rename(x); else { select(x.id); tool = 'bone'; renderTools(); } } },
      h('span', { class: 't' }, '🦴 ' + x.name), h('small', { class: 'tag' }, [x.physics?.on ? 'physics' : '', att ? `${att} attached` : '', x.keys && Object.values(x.keys).some((k) => k?.length) ? '◆' : ''].filter(Boolean).join(' ')));
    b.append(row);
  }
  const s = sel();
  if (s && isBone(s)) {
    b.append(h('h2', null, s.name),
      h('div', { class: 'row wrap' }, h('button', { class: 'btn small', onclick: () => rename(s) }, 'Rename'), h('button', { class: 'btn small danger', onclick: () => removeNode(s) }, 'Delete bone'), h('button', { class: 'btn small', onclick: () => showTab('motion') }, 'Pose, physics & motion')),
      h('div', { class: 'grid2', style: 'margin-top:8px' },
        numField('Joint X', () => s.pivot.x, (v) => { s.pivot.x = v; s.x = v; }), numField('Joint Y', () => s.pivot.y, (v) => { s.pivot.y = v; s.y = v; }),
        numField('Angle (°)', () => ((s.angle || 0) * 180) / Math.PI, (v) => (s.angle = (v * Math.PI) / 180)), numField('Length', () => s.len || 60, (v) => (s.len = Math.max(4, v)))),
      h('label', { class: 'field', style: 'margin-top:6px' }, 'Parent', parentSelect(s)));
    // attach layers
    const imgs = p.layers.filter((l) => !l.isGroup && !isBone(l));
    const attSel = h('select', null, h('option', { value: '' }, 'Attach a layer to this bone (rigid)…'), ...imgs.map((l) => h('option', { value: l.id }, l.name + (l.parent === s.id ? ' ✓' : ''))));
    attSel.onchange = () => { const l = byId(attSel.value); if (l) { l.parent = s.id; l.skin = undefined; changed(); renderAll(); toast(`${l.name} now follows ${s.name}`); } };
    b.append(h('h2', null, 'Attach'), attSel);
  }
}
function numField(label: string, get: () => number, set: (v: number) => void) {
  const inp = h('input', { type: 'number', step: 1, value: Math.round(get() * 10) / 10 });
  inp.oninput = () => { if (inp.value === '' || isNaN(+inp.value)) return; set(+inp.value); changed(); };
  return h('label', { class: 'field' }, label, inp);
}
function parentSelect(l: Layer) {
  const opts = parentOptions(l);
  const s = h('select', null, h('option', { value: '', selected: !l.parent }, '— none (top level) —'),
    ...opts.map((o) => h('option', { value: o.id, selected: o.id === l.parent }, (isBone(o) ? '🦴 ' : o.isGroup ? '▾ ' : '') + o.name)));
  s.onchange = () => { l.parent = s.value || null; if (l.parent) l.skin = undefined; sim.reset(); changed(); renderAll(); };
  return s;
}

let syncPivotInputs = () => {};
function slider(label: string, min: number, max: number, step: number, get: () => number, set: (v: number) => void, unit = '') {
  const val = h('span', { class: 'val' }, `${+get().toFixed(3)}${unit}`);
  const r = h('input', { type: 'range', min, max, step, value: get(), oninput: () => { set(+r.value); val.textContent = `${+(+r.value).toFixed(3)}${unit}`; changed(); } });
  return h('label', { class: 'field slider-field' }, h('span', { class: 'row' }, h('span', { class: 'grow' }, label), val), r);
}
(render as any).motionValues = () => {};
function renderMotion() {
  const b = bodies.motion; b.replaceChildren();
  (render as any).motionValues = () => {};
  const l = sel();
  if (!project || !l) { b.append(h('p', { class: 'status' }, 'Select a layer or a bone first (in Layers, Bones, or by tapping it on the stage).')); return; }
  const p = project;
  b.append(h('h2', null, (isBone(l) ? '🦴 ' : '') + l.name));
  b.append(h('label', { class: 'field' }, 'Parent (follows it)', parentSelect(l)),
    h('div', { class: 'row wrap', style: 'margin-top:6px' }, h('button', { class: 'btn small', onclick: () => { showTab('layers'); startPickParent(); } }, 'Set parent by tapping'), l.parent ? h('button', { class: 'btn small', onclick: () => setParent(l, null) }, 'Unparent') : null));
  if (!isBone(l)) {
    b.append(h('p', { class: 'note' }, 'The anchor (yellow dot) is the point the layer rotates and bends around: the root of a hair strand, the neck of a head, the bottom of a bouncing character. Drag it on the stage or use the buttons.'));
    const px = h('input', { type: 'number', value: Math.round(l.pivot.x), oninput: () => { l.pivot.x = +px.value; changed(); } });
    const py = h('input', { type: 'number', value: Math.round(l.pivot.y), oninput: () => { l.pivot.y = +py.value; changed(); } });
    syncPivotInputs = () => { px.value = String(Math.round(l.pivot.x)); py.value = String(Math.round(l.pivot.y)); };
    const setPv = (fx: number, fy: number) => { l.pivot = { x: Math.round(l.x + l.w * fx), y: Math.round(l.y + l.h * fy) }; syncPivotInputs(); changed(); };
    b.append(h('h2', null, 'Anchor'), h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'Anchor X', px), h('label', { class: 'field' }, 'Anchor Y', py)),
      h('div', { class: 'chips', style: 'margin-top:6px' },
        h('button', { class: 'chip', onclick: () => setPv(0.5, 0.02) }, 'Top'), h('button', { class: 'chip', onclick: () => setPv(0.5, 0.5) }, 'Center'),
        h('button', { class: 'chip', onclick: () => setPv(0.5, 0.98) }, 'Bottom'), h('button', { class: 'chip', onclick: () => setPv(0.02, 0.5) }, 'Left'), h('button', { class: 'chip', onclick: () => setPv(0.98, 0.5) }, 'Right')),
      slider('Depth (for looking around)', -1, 1, 0.05, () => l.depth, (v) => (l.depth = v)));
  } else syncPivotInputs = () => {};

  // pose at the playhead (keyframes)
  const poseBox = h('div', { class: 'grid3' });
  const inputs: Partial<Record<Prop, HTMLInputElement>> = {};
  for (const pr of PROPS) {
    const inp = h('input', { type: 'number', step: pr.step, value: +propNow(l, pr.id).toFixed(3) });
    inp.oninput = () => { if (inp.value === '' || isNaN(+inp.value)) return; setProp(l, pr.id, +inp.value); changed(); };
    inputs[pr.id] = inp;
    const hasKeys = !!l.keys?.[pr.id]?.length;
    poseBox.append(h('label', { class: 'field' + (hasKeys ? ' keyed' : '') }, `${pr.label}${hasKeys ? ' ◆' : ''}`, inp));
  }
  (render as any).motionValues = () => { for (const pr of PROPS) { const i = inputs[pr.id]; if (i && document.activeElement !== i) i.value = String(+propNow(l, pr.id).toFixed(3)); } };
  b.append(h('h2', null, 'Pose at playhead'), h('p', { class: 'note' }, 'Values with ◆ come from keyframes. With ● Record on, any change here or on the stage adds a keyframe at the playhead; with it off, you change the resting pose.'), poseBox,
    h('div', { class: 'row wrap', style: 'margin-top:6px' },
      h('button', { class: 'btn small', onclick: () => { keyAll(l); changed(); renderMotion(); } }, '◆ Key all here'),
      h('button', { class: 'btn small danger', onclick: () => { l.keys = {}; changed(); renderMotion(); toast('Keyframes cleared'); } }, 'Clear keyframes')));

  // physics
  const ph = l.physics;
  b.append(h('h2', null, 'Physics'), h('p', { class: 'note' }, 'With physics on, this layer or bone swings when its parent moves, then settles: hair, ears, tails, ribbons, earrings. It needs a parent that moves (keyframes, bounce, sway…). Stiffness = how fast it returns, Damping = how quickly the swing dies, Inertia = how strongly it reacts.'),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!ph?.on, onchange: (e: any) => { if (e.target.checked) l.physics = { ...(l.physics || defaultPhysics()), on: true }; else if (l.physics) l.physics.on = false; sim.reset(); changed(); renderMotion(); } }), 'Physics on'));
  if (ph?.on) b.append(
    slider('Stiffness', 1, 200, 1, () => ph.stiffness, (v) => (ph.stiffness = v)),
    slider('Damping', 0, 30, 0.5, () => ph.damping, (v) => (ph.damping = v)),
    slider('Inertia', 0, 5, 0.05, () => ph.inertia, (v) => (ph.inertia = v)),
    slider('Gravity', 0, 5, 0.05, () => ph.gravity, (v) => (ph.gravity = v)),
    slider('Max swing', 5, 180, 1, () => ph.limit, (v) => (ph.limit = v), '°'));

  // mesh binding to bones (images only)
  const bones = p.layers.filter(isBone);
  if (!isBone(l) && !l.isGroup && bones.length) {
    const box = h('div', { class: 'chips' });
    for (const bn of bones) {
      const on = !!l.skin?.includes(bn.id);
      box.append(h('button', { class: 'chip' + (on ? ' on' : ''), onclick: () => { const s = new Set(l.skin || []); if (on) s.delete(bn.id); else s.add(bn.id); l.skin = [...s]; if (l.skin.length) l.parent = null; changed(); renderMotion(); renderLayers(); } }, bn.name));
    }
    b.append(h('h2', null, 'Mesh: bend with bones'), h('p', { class: 'note' }, 'Pick two or more bones and this layer becomes a mesh that bends between them (like an arm at the elbow or a long braid). Each point follows its nearest bones. Picking bones here detaches the layer from its parent.'), box,
      h('div', { class: 'row wrap', style: 'margin-top:6px' }, h('button', { class: 'btn small', onclick: () => {
        // auto: bones whose segment passes over the layer
        const hit = bones.filter((bn) => { const t2 = boneTail(bn); const inside = (q: { x: number; y: number }) => q.x >= l.x && q.x <= l.x + l.w && q.y >= l.y && q.y <= l.y + l.h; return inside(bn.pivot) || inside(t2) || inside({ x: (bn.pivot.x + t2.x) / 2, y: (bn.pivot.y + t2.y) / 2 }); });
        if (!hit.length) { toast('No bone crosses this layer. Draw bones over it first.', true); return; }
        l.skin = hit.map((x) => x.id); l.parent = null; changed(); renderMotion(); renderLayers(); toast(`Bound to ${hit.length} bone${hit.length > 1 ? 's' : ''}`);
      } }, 'Auto-bind to bones over this layer'), l.skin?.length ? h('button', { class: 'btn small danger', onclick: () => { l.skin = undefined; changed(); renderMotion(); renderLayers(); } }, 'Unbind') : null));
  }

  // automatic motions
  b.append(h('h2', null, 'Automatic motions'), h('p', { class: 'note' }, 'Loops by itself on top of keyframes: Rotate (swing or spin around the anchor), Move (slide a distance in a direction), Bend, Bounce… Speed is how many times it repeats per loop, so the loop stays seamless.'));
  if (!l.behaviors.length) b.append(h('p', { class: 'status' }, 'None yet.'));
  l.behaviors.forEach((bh, i) => b.append(behaviorCard(l, bh, i)));
  const sel2 = h('select', null, h('option', { value: '' }, 'Add a motion…'), ...BEHAVIORS.filter((d) => !(isBone(l) && (d.type === 'bend' || d.type === 'blink' || d.type === 'talk'))).map((d) => h('option', { value: d.type }, d.label)));
  sel2.onchange = () => { if (!sel2.value) return; l.behaviors.push(defaultBehavior(sel2.value as BehaviorType)); changed(); renderMotion(); renderLayers(); };
  b.append(sel2);
}

function behaviorCard(l: Layer, bh: Behavior, i: number) {
  const d = BEHAVIORS.find((x) => x.type === bh.type)!;
  const card = h('div', { class: 'maprow' });
  card.append(h('div', { class: 'row' }, h('strong', { class: 'grow' }, d.label), h('button', { class: 'btn small danger', onclick: () => { l.behaviors.splice(i, 1); changed(); renderMotion(); renderLayers(); } }, 'Remove')),
    h('p', { class: 'note' }, d.help));
  if (bh.type === 'blink') {
    const r = h('select', { onchange: (e: any) => { bh.role = e.target.value; changed(); } },
      ...[['squash', 'Squash this layer shut'], ['open', 'Open eye: hide while blinking'], ['closed', 'Closed eye: show only while blinking']].map(([v, t]) => h('option', { value: v, selected: bh.role === v }, t)));
    card.append(r);
    return card;
  }
  card.append(slider(bh.type === 'talk' ? 'Frames per second' : `Amount (${d.unit})`, d.amp[0], d.amp[1], d.amp[2], () => bh.amp, (v) => (bh.amp = v)));
  if (bh.type === 'move') {
    card.append(slider('Direction (0° right, 90° down)', 0, 359, 1, () => bh.dir ?? 90, (v) => (bh.dir = v), '°'),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!bh.ease, onchange: (e: any) => { bh.ease = e.target.checked ? 1 : 0; changed(); } }), 'One way, then jump back (conveyor)'));
  }
  if (bh.type === 'spin') card.append(h('p', { class: 'status' }, 'Positive = clockwise, negative = counter-clockwise.'));
  if (bh.type === 'turn') card.append(h('select', { onchange: (e: any) => { bh.dir = +e.target.value; changed(); } },
    h('option', { value: 0, selected: (bh.dir ?? 0) !== 90 }, 'Left ↔ right (Y axis)'), h('option', { value: 90, selected: bh.dir === 90 }, 'Up ↕ down (X axis)')));
  if (bh.type !== 'talk' && bh.type !== 'look' && bh.type !== 'spin') {
    card.append(slider('Speed (repeats per loop)', 1, 12, 1, () => bh.cycles, (v) => (bh.cycles = v)),
      slider('Timing offset', 0, 1, 0.01, () => bh.phase, (v) => (bh.phase = v)));
  }
  if (bh.type === 'bend') card.append(slider('Wave from root to tip', 0, 1, 0.01, () => bh.lag ?? 0.35, (v) => (bh.lag = v)));
  if (bh.type === 'bounce') card.append(slider('Squash & stretch', 0, 1, 0.01, () => bh.squash ?? 0.5, (v) => (bh.squash = v)));
  return card;
}

function renderTemplate() {
  const b = bodies.template; b.replaceChildren();
  if (!project) { b.append(h('p', { class: 'status' }, 'Import an illustration first.')); return; }
  const p = project;
  b.append(h('h2', null, 'Start from a template'), h('p', { class: 'note' }, 'A template reads your layer names and gives each part a motion. It replaces the current motions; you can fine-tune afterwards in Motion.'));
  const grid = h('div', { class: 'tpl-grid' });
  for (const tp of TEMPLATES) grid.append(h('button', { class: 'tpl' + (p.template === tp.id ? ' on' : ''), onclick: () => { applyTemplate(p, tp.id); changed(); renderAll(); toast(`Template: ${tp.label}`); } }, h('strong', null, tp.label), h('small', null, tp.help)));
  b.append(grid, h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'btn small', onclick: showNaming }, 'Layer naming guide')));
  b.append(h('h2', null, 'Loop'), slider('Loop length', 0.5, 10, 0.1, () => p.loop, (v) => { p.loop = v; t = t % v; }, ' s'),
    h('p', { class: 'note' }, 'Every motion repeats a whole number of times inside the loop, so the exported GIF loops without a jump. Emotes: 1–2 s. Illustrations: 3–6 s.'),
    slider('Blinks per loop', 0, 4, 1, () => p.blinks.length, (v) => { p.blinks = Array.from({ length: v }, (_, i) => (0.6 + i * (1 / Math.max(1, v)) + (i % 2) * 0.07) % 1); }));
  const look = h('div', { class: 'chips' });
  for (const [id, label] of [['none', 'Still'], ['wander', 'Look around'], ['pointer', 'Follow my finger']] as const) {
    look.append(h('button', { class: 'chip' + (p.lookMode === id ? ' on' : ''), onclick: () => { p.lookMode = id; changed(); renderTemplate(); } }, label));
  }
  b.append(h('h2', null, 'Looking'), look, slider('Look distance', 0, 5, 0.1, () => p.lookAmount, (v) => (p.lookAmount = v), '%'),
    h('p', { class: 'note' }, 'Layers with depth move when the character looks around: front parts more, back hair the other way. That gives a soft 3D head turn. Set depth per layer in Motion.'));
}

function renderProject() {
  const b = bodies.project; b.replaceChildren();
  if (!project) { b.append(h('p', { class: 'status' }, 'Import an illustration first.')); return; }
  const p = project;
  const name = h('input', { type: 'text', value: p.name, oninput: () => { p.name = name.value; nameLbl.textContent = p.name; changed(); } });
  b.append(h('h2', null, 'Project'), h('label', { class: 'field' }, 'Name', name),
    h('div', { class: 'status' }, `${p.width} × ${p.height} px · ${p.layers.filter((l) => !l.isGroup).length} layers`),
    h('p', { class: 'note' }, 'Projects save themselves on this device. Download a .rigdesk file to keep a copy or open it on another device.'),
    h('div', { class: 'row wrap' },
      h('button', { class: 'btn primary', onclick: async () => download(await projectZip(), `${safeName(p.name)}.rigdesk.zip`) }, 'Download project'),
      h('button', { class: 'btn', onclick: async () => share(await projectZip(), `${safeName(p.name)}.rigdesk.zip`) }, 'Share'),
      h('button', { class: 'btn', onclick: pickImport }, 'Import another'),
      h('button', { class: 'btn danger', onclick: async () => { try { await dbDo('readwrite', (s) => s.delete(projectId)); } catch { /* */ } project = null; renderer.clear(); renderAll(); nameLbl.textContent = 'No illustration open'; showStart(); } }, 'Close & remove from device')));
}

// ---------- export ----------
const ex = { preset: 'emote', size: 512, fps: 24, bg: 'transparent', color: '#ffffff', repeats: 1, dither: true };
let exporting = false;
function renderExport() {
  const b = bodies.export; b.replaceChildren();
  if (!project) { b.append(h('p', { class: 'status' }, 'Import an illustration first.')); return; }
  const p = project;
  const chips = (opts: [string, string][], key: 'preset' | 'bg', after?: () => void) => {
    const w = h('div', { class: 'chips' });
    for (const [label, v] of opts) w.append(h('button', { class: 'chip' + ((ex as any)[key] === v ? ' on' : ''), onclick: () => { (ex as any)[key] = v; renderExport(); after?.(); } }, label));
    return w;
  };
  b.append(h('h2', null, 'What to make'), chips([['Emote pack (GIF 112 · 56 · 28)', 'emote'], ['GIF', 'gif'], ['WebP', 'webp'], ['MP4', 'mp4']], 'preset'));
  if (ex.preset === 'emote') b.append(h('p', { class: 'note' }, 'Makes the three Twitch emote sizes from one render (drawn large, then scaled down sharply), plus a ZIP with all of them.'));
  if (ex.preset !== 'emote') {
    b.append(h('div', { class: 'grid2', style: 'margin-top:8px' },
      h('label', { class: 'field' }, 'Long edge', h('select', { onchange: (e: any) => (ex.size = +e.target.value) }, ...[112, 256, 360, 512, 720, 1000, 1080, 1440].map((v) => h('option', { value: v, selected: ex.size === v }, `${v} px`)))),
      h('label', { class: 'field' }, 'Frame rate', h('select', { onchange: (e: any) => (ex.fps = +e.target.value) }, ...[12, 15, 20, 24, 30, 50, 60].map((v) => h('option', { value: v, selected: ex.fps === v }, `${v} fps`))))));
  } else {
    b.append(h('label', { class: 'field', style: 'margin-top:8px' }, 'Frame rate', h('select', { onchange: (e: any) => (ex.fps = +e.target.value) }, ...[12, 15, 20, 24, 30, 50].map((v) => h('option', { value: v, selected: ex.fps === v }, `${v} fps`)))));
  }
  const color = h('input', { type: 'color', value: ex.color, oninput: (e: any) => (ex.color = e.target.value) });
  b.append(h('h2', null, 'Background'), h('div', { class: 'row wrap' }, chips([['Transparent', 'transparent'], ['Colour', 'color']], 'bg'), color),
    h('p', { class: 'note' }, 'MP4 has no transparency and always uses the colour.'),
    slider('Repeat the loop', 1, 4, 1, () => ex.repeats, (v) => (ex.repeats = v), '×'),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: ex.dither, onchange: (e: any) => (ex.dither = e.target.checked) }), 'GIF: light dithering'));
  const prog = h('div', { class: 'progress' }, h('i'));
  const status = h('div', { class: 'status' });
  const result = h('div', { class: 'result' });
  const go = h('button', { class: 'btn primary', disabled: ex.preset === 'webp' && !canEncodeWebP() }, ex.preset === 'emote' ? 'Make emotes' : `Render ${ex.preset.toUpperCase()}`);
  go.onclick = () => runExport(prog, status, result);
  b.append(h('div', { style: 'margin-top:12px' }, go), h('div', { style: 'margin-top:10px' }, prog), status, result,
    h('div', { class: 'status' }, `${p.width} × ${p.height} px canvas · ${(p.loop * ex.repeats).toFixed(1)} s`));
}

async function renderFrames(outW: number, outH: number, fps: number, onFrame: (c: HTMLCanvasElement, i: number, n: number) => Promise<void>) {
  const p = project!;
  const dur = p.loop * ex.repeats;
  const n = Math.max(1, Math.round(dur * fps));
  // draw large, then scale down in halves for crisp small emotes
  const big = Math.min(2048, Math.max(outW, outH) * (Math.max(outW, outH) <= 256 ? 4 : 1.5));
  const k = big / Math.max(p.width, p.height);
  const rc = h('canvas', { width: Math.round(p.width * k), height: Math.round(p.height * k) });
  const r = new AnimRenderer(rc);
  for (const l of p.layers) if (!l.isGroup && blobs[l.id]) await r.setImage(l.id, blobs[l.id]);
  const out = h('canvas', { width: outW, height: outH });
  const octx = out.getContext('2d', { willReadFrequently: true })!;
  const step = h('canvas');
  // physics runs one loop first so the recording starts already swinging
  const sm = new Sim();
  const warm = Math.round(p.loop * fps);
  for (let i = 0; i < warm; i++) evaluate(p, (i / fps) % p.loop, { x: 0, y: 0 }, sm, 1 / fps);
  try {
    for (let i = 0; i < n; i++) {
      const tt = (i / fps) % p.loop;
      const ps = evaluate(p, tt, { x: 0, y: 0 }, sm, 1 / fps);
      r.draw(p, ps, { sx: 2 / p.width, sy: -2 / p.height, ox: -1, oy: 1 });
      // halve until close, then final scale (keeps small sizes sharp)
      let src: CanvasImageSource = rc, sw = rc.width, sh = rc.height;
      while (sw / 2 >= outW * 1.4) {
        step.width = Math.round(sw / 2); step.height = Math.round(sh / 2);
        const sc = step.getContext('2d')!; sc.clearRect(0, 0, step.width, step.height); sc.imageSmoothingQuality = 'high';
        sc.drawImage(src, 0, 0, step.width, step.height);
        const copy = h('canvas', { width: step.width, height: step.height }); copy.getContext('2d')!.drawImage(step, 0, 0);
        src = copy; sw = copy.width; sh = copy.height;
      }
      octx.clearRect(0, 0, outW, outH);
      if (ex.bg === 'color' || ex.preset === 'mp4') { octx.fillStyle = ex.color; octx.fillRect(0, 0, outW, outH); }
      octx.imageSmoothingQuality = 'high';
      octx.drawImage(src, 0, 0, outW, outH);
      await onFrame(out, i, n);
    }
  } finally { r.clear(); }
  return n;
}

async function encodeGif(size: number, fps: number, onProg: (f: number) => void): Promise<Blob> {
  const p = project!;
  const k = size / Math.max(p.width, p.height);
  const w = Math.max(1, Math.round(p.width * k)), hh = Math.max(1, Math.round(p.height * k));
  const frames: Uint8ClampedArray[] = [];
  await renderFrames(w, hh, fps, async (c, i, n) => { frames.push(c.getContext('2d')!.getImageData(0, 0, w, hh).data); onProg((i + 1) / n * 0.6); if (i % 3 === 0) await sleep(); });
  const [r, g, b] = [1, 3, 5].map((x) => parseInt(ex.color.slice(x, x + 2), 16)) as [number, number, number];
  const enc = new GifEncoder({ width: w, height: hh, transparent: ex.bg === 'transparent', matte: [r, g, b], dither: ex.dither && size > 64, loop: 0 });
  const st = Math.max(1, Math.floor(frames.length / 12));
  enc.buildPalette(frames.filter((_, j) => j % st === 0));
  for (let i = 0; i < frames.length; i++) { enc.addFrame(frames[i], 1000 / fps); onProg(0.6 + ((i + 1) / frames.length) * 0.4); if (i % 4 === 0) await sleep(); }
  return enc.finish();
}

async function runExport(prog: HTMLElement, status: HTMLElement, result: HTMLElement) {
  if (!project || exporting) return;
  const p = project;
  const bar = prog.firstElementChild as HTMLElement;
  const setP = (f: number) => (bar.style.width = `${Math.round(f * 100)}%`);
  exporting = true; result.replaceChildren(); status.textContent = 'Rendering…';
  const base = safeName(p.name);
  try {
    if (ex.preset === 'emote') {
      const sizes = [112, 56, 28];
      const outs: { size: number; blob: Blob }[] = [];
      for (let s = 0; s < sizes.length; s++) {
        status.textContent = `Rendering ${sizes[s]} px…`;
        const blob = await encodeGif(sizes[s], ex.fps, (f) => setP((s + f) / sizes.length));
        outs.push({ size: sizes[s], blob });
      }
      const zip = await writeZip(await Promise.all(outs.map(async (o) => ({ path: `${base}_${o.size}.gif`, data: new Uint8Array(await o.blob.arrayBuffer()) }))));
      result.append(h('div', { class: 'emote-row' }, ...outs.map((o) => h('figure', null, h('img', { src: URL.createObjectURL(o.blob), alt: `${o.size} px` }), h('figcaption', null, `${o.size}px · ${(o.blob.size / 1024).toFixed(0)} KB`, o.blob.size > 1024 * 1024 ? ' ⚠ over 1 MB' : '')))),
        h('div', { class: 'row wrap' }, ...outs.map((o) => h('button', { class: 'btn small', onclick: () => download(o.blob, `${base}_${o.size}.gif`) }, `${o.size}px`)),
          h('button', { class: 'btn primary', onclick: () => download(zip, `${base}_emotes.zip`) }, 'All as ZIP'), h('button', { class: 'btn', onclick: () => share(zip, `${base}_emotes.zip`) }, 'Share')),
        h('p', { class: 'status' }, 'Twitch: animated emotes must be under 1 MB each and at most 60 frames. Lower the frame rate or loop length if needed.'));
      status.textContent = 'Done.';
    } else {
      const k = ex.size / Math.max(p.width, p.height);
      let w = Math.max(2, Math.round(p.width * k)), hh = Math.max(2, Math.round(p.height * k));
      let blob: Blob;
      if (ex.preset === 'gif') blob = await encodeGif(ex.size, ex.fps, setP);
      else if (ex.preset === 'webp') {
        const an = new WebPAnimator(w, hh);
        await renderFrames(w, hh, ex.fps, async (c, i, n) => { const bl = await new Promise<Blob | null>((r) => c.toBlob(r, 'image/webp', 0.9)); an.addFrame(new Uint8Array(await bl!.arrayBuffer()), 1000 / ex.fps); setP((i + 1) / n); });
        blob = an.finish();
      } else {
        if (!canEncodeMp4()) throw new Error('This browser cannot make MP4 here. Use GIF or WebP, or try Chrome.');
        w &= ~1; hh &= ~1;
        const mp = await Mp4Writer.create(w, hh, ex.fps, Math.round(Math.min(12e6, w * hh * ex.fps * 0.2)));
        await renderFrames(w, hh, ex.fps, async (c, i, n) => { await mp.addFrame(c); setP((i + 1) / n); });
        blob = await mp.finish();
      }
      const ext = ex.preset;
      const name = `${base}.${ext}`;
      const url = URL.createObjectURL(blob);
      result.append(ext === 'mp4' ? h('video', { src: url, controls: true, loop: true, autoplay: true, muted: true, playsInline: true }) : h('img', { src: url, alt: 'Animation' }),
        h('div', { class: 'status' }, `${name} · ${w} × ${hh} · ${(blob.size / 1048576).toFixed(2)} MB${blob.size > 8 * 1048576 ? ' — over 8 MB (VGen limit)' : ''}`),
        h('div', { class: 'row wrap' }, h('button', { class: 'btn primary', onclick: () => download(blob, name) }, 'Download'), h('button', { class: 'btn', onclick: () => share(blob, name) }, 'Share')));
      status.textContent = 'Done.';
    }
    setP(1);
  } catch (e: any) { console.error(e); status.textContent = `Failed: ${e.message || e}`; setP(0); }
  finally { exporting = false; last = performance.now(); }
}

// ---------- start ----------
renderAll();
showStart();
(window as any).__anim = { get project() { return project; }, get view() { return view; }, get t() { return t; }, importFiles, evaluate, select, showTab, setTool: (x: typeof tool) => { tool = x; renderTools(); }, setRec: (v: boolean) => { if (recording !== v) tlRec.click(); }, pause: () => { playing = false; } };
