// Rig Desk — Animate: turn a layered illustration (PSD from Clip Studio) into a looping animation.
import { isRemixFile, projectToRemix, remixToProject } from './remix';
import { readPsd, PsdNode } from './psd';
import { AnimRenderer } from './render';
import { BEHAVIORS, Behavior, BehaviorType, Key, Layer, Mat, Movement, PROPS, Project, Prop, Sim, TEMPLATES, apply, applyTemplate, boneTail, defaultBehavior, defaultMovement, defaultPhysics, drawOrder, evaluate, inv, isBone, migrateLayer, sampleKeys, setKey } from './rig';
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
const fullBtn = h('button', { class: 'hbtn', title: 'Clean preview: hides menus, bones, handles and hints (good for screen recording)' }, 'Preview');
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

// right: inspector with Remix-style tabs; left: the layer tree (always visible)
const tabs = h('nav', { class: 'tabs' });
const bodies: Record<string, HTMLElement> = {};
const REMIX_TABS: [string, string][] = [['properties', 'Properties'], ['movement', 'Movement'], ['physics', 'Physics'], ['model', 'Model'], ['export', 'Export']];
const SPINE_TABS: [string, string][] = [['bone', 'Transform'], ['bind', 'Rig'], ['physics', 'Physics'], ['model', 'Model'], ['export', 'Export']];
const TABS: [string, string][] = [['properties', 'Properties'], ['movement', 'Movement'], ['bone', 'Transform'], ['bind', 'Rig'], ['physics', 'Physics'], ['model', 'Model'], ['export', 'Export']];
for (const [id] of TABS) bodies[id] = h('div', { class: 'tab-body', hidden: id !== 'properties' });
function buildTabs() {
  tabs.replaceChildren(...(editor === 'spine' ? SPINE_TABS : REMIX_TABS).map(([id, label]) => h('button', { 'data-tab': id, class: id === activeTab ? 'on' : '', onclick: () => showTab(id) }, label)));
}
bodies.layers = h('div', { class: 'tab-body layers-body' });
const panel = h('aside', { id: 'panel' }, tabs, ...TABS.map(([id]) => bodies[id]));
const layersPanel = h('aside', { id: 'layersPanel' }, bodies.layers);
const nameLbl = h('div', { class: 'model-name' }, 'No illustration open');
const modeSeg = h('div', { class: 'mode-seg', role: 'group', 'aria-label': 'Editor mode' },
  h('button', { 'data-m': 'remix', class: 'on', title: 'PNGTuber Remix style: layers, Movement, Physics', onclick: () => switchEditor('remix') }, 'Remix'),
  h('button', { 'data-m': 'spine', title: 'Spine style: skeleton, Setup / Animate, keys per bone', onclick: () => switchEditor('spine') }, 'Spine'));
const undoBtn = h('button', { class: 'btn', title: 'Undo (Ctrl+Z)', disabled: true }, 'Undo');
const header = h('header', { class: 'top' },
  h('button', { class: 'btn', onclick: () => { location.hash = ''; location.reload(); } }, 'Home'),
  h('div', { class: 'brand' }, h('img', { src: 'icon.svg', alt: '', width: 26, height: 26 }), h('span', null, 'Animate')),
  nameLbl, modeSeg,
  h('div', { class: 'top-actions' }, undoBtn, h('button', { class: 'btn primary', onclick: () => pickImport() }, 'Import'), h('button', { class: 'btn', onclick: () => showTab('export') }, 'Export')));
const work = h('div', { class: 'work' }, stage, timeline);
root.append(header, h('main', { class: 'anim-main' }, layersPanel, work, panel));
installTips(root);
let activeTab = 'properties';
function showTab(id: string) {
  if (id === 'layers' || id === 'motion') id = id === 'motion' ? 'movement' : 'properties';
  if (id === 'template' || id === 'project') id = 'model';
  if (id === 'bones') id = 'bind';
  const allowed = (editor === 'spine' ? SPINE_TABS : REMIX_TABS).map(([k]) => k);
  if (!allowed.includes(id)) id = editor === 'spine' ? (id === 'properties' ? 'bone' : id === 'movement' ? 'bind' : 'bone') : (id === 'bone' ? 'properties' : 'movement');
  activeTab = id;
  tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('on', (b as HTMLElement).dataset.tab === id));
  for (const [k] of TABS) bodies[k].hidden = k !== id;
  if (editor === 'spine') tool = sTool === 'create' ? 'bone-new' : 'bone';
  else tool = 'layer';
  renderTools();
  render[id]?.();
}

const fileIn = h('input', { type: 'file', accept: '.psd,.pngRemix,.pngremix,.png,.webp,.jpg,.jpeg,.zip,.rigdesk,image/png,image/vnd.adobe.photoshop', multiple: true, hidden: true });
document.body.append(fileIn);
function pickImport() { fileIn.click(); }
fileIn.onchange = () => { const f = [...(fileIn.files || [])]; fileIn.value = ''; if (f.length) importFiles(f); };

// ---------- state ----------
let project: Project | null = null;
let projectId = '';
let blobs: Record<string, Blob> = {};
let selected: string | null = null;
const selection = new Set<string>();  // multi-select (selected = the main one)
let multiMode = false;                // iPad: taps add to the selection
let selKey: { prop: Prop; t: number } | null = null;
let renderer: AnimRenderer;
try { renderer = new AnimRenderer(canvas); } catch (e: any) { toast(e.message, true); throw e; }
let playing = true, t = 0, last = performance.now();
let recording = false;
let tool: 'layer' | 'bone' | 'bone-new' = 'layer';
let editor: 'remix' | 'spine' = 'remix';
let phase: 'setup' | 'animate' = 'animate';
let sTool: 'rotate' | 'translate' | 'scale' | 'create' = 'rotate';
const sim = new Sim();
const pointer = { x: 0, y: 0 };
const view = { ox: 0, oy: 0, scale: 1 };
const BGS = ['bg-checker', 'bg-white', 'bg-black', 'bg-green'];
let bgI = 0;
bgBtn.onclick = () => { stage.classList.remove(BGS[bgI]); bgI = (bgI + 1) % BGS.length; stage.classList.add(BGS[bgI]); };
const previewing = () => document.body.classList.contains('full');
fullBtn.onclick = () => { const on = document.body.classList.toggle('full'); fullBtn.textContent = on ? 'Exit preview' : 'Preview'; if (on) { pickParentFor = null; if (tool === 'bone-new') tool = 'bone'; } requestAnimationFrame(() => requestAnimationFrame(() => { resize(); fit(); })); };
function togglePlay() { playing = !playing; tlPlay.textContent = playing ? 'Pause' : 'Play'; }
tlPlay.onclick = togglePlay;
tlRec.onclick = () => { if (editor === 'spine') { setPhase(phase === 'animate' ? 'setup' : 'animate'); return; } recording = !recording; tlRec.classList.toggle('on', recording); toast(recording ? 'Record on: moving or rotating on the stage adds keyframes' : 'Record off: moving or rotating changes the resting pose'); };
tlKey.onclick = () => { const l = sel(); if (!l || !project) { toast('Select a layer or bone first'); return; } if (isSetup()) { toast('Switch to ANIMATE to add keys'); return; } if (editor === 'spine') { for (const pr of PROPS) keyAbs(l, pr.id, snapT(t), propNow(l, pr.id)); toast(`Key at frame ${Math.round(t * FPS)}`); } else keyAll(l); changed(); renderAll(); };
tlDel.onclick = () => {
  if (editor === 'spine') { dsDeleteKey(); return; }
  const l = sel();
  if (!l || !selKey || !l.keys?.[selKey.prop]) { toast('Tap a keyframe diamond first'); return; }
  const arr = l.keys[selKey.prop]!;
  const i = arr.findIndex((k) => Math.abs(k.t - selKey!.t) < 1e-3);
  if (i >= 0) arr.splice(i, 1);
  selKey = null; changed();
};
tlEase.onchange = () => { if (editor === 'spine') { dsSetEase(tlEase.value as Key['ease']); return; } const l = sel(); const k = selKey && l?.keys?.[selKey.prop]?.find((x) => Math.abs(x.t - selKey!.t) < 1e-3); if (k) { k.ease = tlEase.value as Key['ease']; changed(); } };
const sel = () => project?.layers.find((x) => x.id === selected) || null;

/** Current value of a property at the playhead (keys or resting pose). */
const isMul = (prop: Prop) => prop === 'sx' || prop === 'sy' || prop === 'op';
function restOf(l: Layer, prop: Prop): number {
  if (prop === 'op') return l.opacity;
  const b = l.base as any;
  const v = b ? b[prop] : undefined;
  return v ?? (prop === 'sx' || prop === 'sy' ? 1 : 0);
}
function propNow(l: Layer, prop: Prop): number {
  const keys = l.keys?.[prop];
  const rest = restOf(l, prop);
  if (!keys?.length) return rest;
  const k = sampleKeys(keys, t, project!.loop, PROPS.find((p) => p.id === prop)!.def);
  return isMul(prop) ? rest * k : rest + k;
}
/** keys are stored on top of the rest pose (added, or multiplied for scale/opacity); this takes the value you see */
function keyAbs(l: Layer, prop: Prop, tt: number, v: number) {
  const rest = restOf(l, prop);
  setKey(l, prop, tt, isMul(prop) ? v / (Math.abs(rest) > 1e-6 ? rest : 1) : v - rest);
}
/** Set a property: as a keyframe when recording (or when it already has keys), otherwise as the resting pose. */
function setProp(l: Layer, prop: Prop, v: number) {
  if (recording || l.keys?.[prop]?.length) { keyAbs(l, prop, +t.toFixed(3), v); selKey = { prop, t: +t.toFixed(3) }; return; }
  if (prop === 'op') { l.opacity = v; return; }
  l.base = l.base || { x: 0, y: 0, rot: 0, sx: 1, sy: 1 };
  (l.base as any)[prop] = v;
}
function keyAll(l: Layer) { for (const p of PROPS) keyAbs(l, p.id, +t.toFixed(3), propNow(l, p.id)); toast(`Keyframe at ${t.toFixed(2)} s`); }

// ---------- undo ----------
const undoStack: string[] = [];
let lastSnap = '';
let snapTimer = 0;
function snapshotSoon() {
  clearTimeout(snapTimer);
  snapTimer = window.setTimeout(() => {
    if (!project) return;
    const cur = JSON.stringify(project);
    if (lastSnap && cur !== lastSnap) { undoStack.push(lastSnap); if (undoStack.length > 60) undoStack.shift(); }
    lastSnap = cur;
    undoBtn.disabled = !undoStack.length;
  }, 350);
}
function undo() {
  if (!project || !undoStack.length) return;
  clearTimeout(snapTimer);
  const prev = undoStack.pop()!;
  project = JSON.parse(prev);
  lastSnap = prev;
  undoBtn.disabled = !undoStack.length;
  sim.reset();
  renderAll(); autosave();
  toast('Undone');
}
undoBtn.onclick = undo;
window.addEventListener('keydown', (e) => {
  const typing = !!(e.target as HTMLElement).closest('input,select,textarea,[contenteditable]');
  if (typing) return;
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); undo(); return; }
  if ((e.ctrlKey || e.metaKey) && k === 'c' && project && sel()) { e.preventDefault(); copyMotion(); return; }
  if ((e.ctrlKey || e.metaKey) && k === 'v' && project && clip) { e.preventDefault(); pasteMotion(false); return; }
  if (editor === 'spine' && project && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const m: Record<string, typeof sTool> = { r: 'rotate', t: 'translate', s: 'scale', c: 'create' };
    if (m[k]) { setSTool(m[k]); renderTree(); return; }
  }
  if (e.code === 'Space' && project) { e.preventDefault(); (document.activeElement as HTMLElement | null)?.blur?.(); togglePlay(); }
});

// ---------- import ----------
async function importFiles(files: File[]) {
  try {
    const f0 = files[0];
    if (files.length === 1 && /\.(zip|rigdesk)$/i.test(f0.name)) return await openProjectZip(f0);
    if (files.length === 1 && /\.psd$/i.test(f0.name)) return await importPsd(f0);
    if (files.length === 1 && isRemixFile(f0.name)) return await importRemix(f0);
    if (files.every((f) => /\.(png|webp|jpe?g)$/i.test(f.name))) return await importImages(files);
    toast('Import a PSD, a .pngRemix model, one or more PNG layers, or a saved .rigdesk project', true);
  } catch (e: any) { console.error(e); toast(e.message || String(e), true); }
}

// PNGTuber Remix model: layers come from state 1; the original file is kept so saving changes only what was edited
let remixNotes: string[] = [];
async function importRemix(file: File) {
  toast('Reading PNGTuber Remix model…');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const { p, files, skipped } = await remixToProject(bytes, file.name);
  files.__remix = new Blob([bytes as BlobPart], { type: 'application/octet-stream' });
  (p as any).editor = 'remix';
  remixNotes = skipped;
  await loadProject(p, files, uid());
  showTab('model');
  toast(`Opened ${p.name} (${p.layers.length} sprites)${skipped.length ? ` · not editable here: ${skipped.join(', ')}` : ''}`);
}
async function saveRemix(shareIt = false) {
  if (!project?.remix || !blobs.__remix) { toast('This project was not opened from a .pngRemix file', true); return; }
  try {
    const out = projectToRemix(project, new Uint8Array(await blobs.__remix.arrayBuffer()));
    const name = `${safeName(project.name)}-rigdesk.pngRemix`;
    const blob = new Blob([out as BlobPart], { type: 'application/octet-stream' });
    if (shareIt) await share(blob, name); else download(blob, name);
    toast(`Saved ${name}. Your original file is unchanged.`);
  } catch (e: any) { console.error(e); toast(`Could not save: ${e.message || e}`, true); }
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
  useTemplate(p, psd.width <= 1200 && psd.width === psd.height ? 'bounce' : 'idle');
  for (const l of p.layers) if (!l.parent && /(^|\b)(background|bg|latar)(\b|$)/i.test(l.name)) l.z = -100;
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
  useTemplate(p, 'bounce');
  await loadProject(p, out, uid());
  toast(layers.length === 1 ? 'One picture: it can bounce, wobble, float or spin. For hair and blinking, import a layered PSD.' : `Imported ${layers.length} layers`);
}

/** apply a template and turn its motions into Remix-style movement values */
function useTemplate(p: Project, id: string) {
  for (const l of p.layers) l.mv = defaultMovement();
  applyTemplate(p, id);
  for (const l of p.layers) migrateLayer(l, p);
}
async function loadProject(p: Project, files: Record<string, Blob>, id: string) {
  for (const l of p.layers) migrateLayer(l, p);
  setTimeout(() => switchEditor((p as any).editor === 'spine' ? 'spine' : 'remix'), 0);
  renderer.clear();
  for (const l of p.layers) if (!l.isGroup && files[l.id]) await renderer.setImage(l.id, files[l.id]);
  project = p; blobs = files; projectId = id; selected = null; selection.clear(); t = 0; selKey = null;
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
  if (blobs.__remix) entries.push({ path: 'remix/source.pngRemix', data: new Uint8Array(await blobs.__remix.arrayBuffer()) });
  return writeZip(entries);
}
async function openProjectZip(file: Blob) {
  const entries = await readZip(await file.arrayBuffer());
  const pj = entries.find((e) => e.path.endsWith('project.json'));
  if (!pj) throw new Error('Not a Rig Desk animation project');
  const p = JSON.parse(new TextDecoder().decode(pj.data)) as Project;
  const files: Record<string, Blob> = {};
  for (const e of entries) { const m = e.path.match(/layers\/(.+)\.png$/); if (m) files[m[1]] = new Blob([e.data as BlobPart], { type: 'image/png' }); }
  const rs = entries.find((e) => e.path === 'remix/source.pngRemix');
  if (rs) files.__remix = new Blob([rs.data as BlobPart]);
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
  const setupNow = isSetup();
  const advance = playing && !dragging && !setupNow;
  if (advance) t = (t + dt) % project.loop;
  pose = evaluate(project, t, pointer, sim, advance ? dt : 0, { setup: setupNow });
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

// ----- skeleton setup edits move the whole chain (like Spine): children keep their joints -----
const boneKids = (b: Layer) => project!.layers.filter((x) => isBone(x) && x.parent === b.id);
const boneDesc = (b: Layer) => [...descendants(b.id)].map((id) => byId(id)!).filter((x) => x && isBone(x));
const isConnected = (k: Layer, par: Layer) => { const t2 = boneTail(par); return Math.hypot(k.pivot.x - t2.x, k.pivot.y - t2.y) < 2; };
function setJoint(d: Layer, x: number, y: number) { d.pivot = { x, y }; d.x = x; d.y = y; }
function editBoneSetup(b: Layer, fn: () => void) {
  const oh = { ...b.pivot }, oa = b.angle || 0;
  const connected = boneKids(b).filter((k) => isConnected(k, b));
  fn();
  const da = (b.angle || 0) - oa, dx = b.pivot.x - oh.x, dy = b.pivot.y - oh.y;
  if (da || dx || dy) {
    const c = Math.cos(da), sn = Math.sin(da);
    for (const d of boneDesc(b)) {
      const rx = d.pivot.x - oh.x, ry = d.pivot.y - oh.y;
      setJoint(d, oh.x + rx * c - ry * sn + dx, oh.y + rx * sn + ry * c + dy);
      d.angle = (d.angle || 0) + da;
    }
  }
  // a new length moves the tip: children joined at the tip go with it
  const tip = boneTail(b);
  for (const k of connected) {
    const sx = tip.x - k.pivot.x, sy = tip.y - k.pivot.y;
    if (Math.abs(sx) + Math.abs(sy) > 1e-6) for (const d of [k, ...boneDesc(k)]) setJoint(d, d.pivot.x + sx, d.pivot.y + sy);
  }
}
/** snap a bone's joint onto its parent bone's tip (the bone and its children move along) */
function connectToParent(b: Layer) {
  const par = byId(b.parent);
  if (!par || !isBone(par)) return false;
  const tip = boneTail(par);
  editBoneSetup(b, () => setJoint(b, tip.x, tip.y));
  return true;
}

function drawOverlay() {
  const ctx = overlay.getContext('2d')!;
  const dpr = overlay.width / Math.max(1, stage.clientWidth);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, overlay.width, overlay.height);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (!project || !pose || previewing()) return;
  const a = toScreen(0, 0), b = toScreen(project.width, project.height);
  ctx.strokeStyle = 'rgba(255,255,255,.18)'; ctx.lineWidth = 1; ctx.setLineDash([4, 4]); ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y); ctx.setLineDash([]);
  // bones
  const boneMode = tool !== 'layer';
  for (const bn of project.layers.filter(isBone)) {
    const par = byId(bn.parent);
    if (!par || !isBone(par)) continue;
    const ch = boneEnds(bn).head, pe = boneEnds(par);
    const vx = pe.tail.x - pe.head.x, vy = pe.tail.y - pe.head.y, L2 = vx * vx + vy * vy || 1;
    const u = Math.max(0, Math.min(1, ((ch.x - pe.head.x) * vx + (ch.y - pe.head.y) * vy) / L2));
    const q = { x: pe.head.x + vx * u, y: pe.head.y + vy * u };
    if (Math.hypot(q.x - ch.x, q.y - ch.y) < 3) continue;
    ctx.globalAlpha = boneMode ? 0.9 : 0.3;
    ctx.strokeStyle = bn.id === selected || par.id === selected ? '#f4d23c' : '#9ad0ff';
    ctx.lineWidth = 1.5; ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(q.x, q.y); ctx.lineTo(ch.x, ch.y); ctx.stroke(); ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }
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
  for (const o of selLayers()) {
    if (o.id === selected || isBone(o) || (o.isGroup && !o.w)) continue;
    const q = posedBox(o);
    ctx.strokeStyle = 'rgba(244,210,60,.55)'; ctx.setLineDash([5, 4]); ctx.lineWidth = 1.2; ctx.beginPath(); q.forEach((v, i) => (i ? ctx.lineTo(v.x, v.y) : ctx.moveTo(v.x, v.y))); ctx.closePath(); ctx.stroke(); ctx.setLineDash([]);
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
  if (editor === 'spine') { drawDopesheet(); return; }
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
  if (editor === 'spine') { dsDown(e); return; }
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
  if (editor === 'spine') { dsMove(e); return; }
  if (!tlDrag || !project) return;
  const r = tlCanvas.getBoundingClientRect(), x = e.clientX - r.left;
  const nt = +(Math.round(tlT(x) * 24) / 24).toFixed(3); // snap to 1/24 s
  if (tlDrag.mode === 'scrub') t = tlT(x);
  else if (tlDrag.key && tlDrag.prop) {
    const l = sel(); const arr = l?.keys?.[tlDrag.prop];
    if (arr && !arr.some((k) => k !== tlDrag!.key && Math.abs(k.t - nt) < 1e-3)) { tlDrag.key.t = Math.min(project.loop - 1 / 48, nt); arr.sort((a, b) => a.t - b.t); selKey = { prop: tlDrag.prop, t: tlDrag.key.t }; t = tlDrag.key.t; }
  }
});
tlCanvas.addEventListener('pointerup', () => { if (tlDrag?.mode === 'key' || dsDrag?.mode === 'key') { changed(); renderAll(); } tlDrag = null; dsDrag = null; });
tlCanvas.addEventListener('wheel', (e) => { if (editor !== 'spine') return; e.preventDefault(); dsScroll += e.deltaY; }, { passive: false });

// ---------- stage pointer: select, move, rotate, pivot, bones, look, pan, pinch ----------
const pts = new Map<number, { x: number; y: number }>();
let pinch: { d: number; cx: number; cy: number } | null = null;
let lastTap = 0, wasPinch = false;
let act: null | { kind: 'move' | 'rotate' | 'pivot' | 'bone-rot' | 'bone-head' | 'bone-new' | 's-rot' | 's-tr' | 's-sc'; l?: Layer; start: { x: number; y: number }; v0: Record<string, number> } = null;
let newBone: { x0: number; y0: number; x1: number; y1: number } | null = null;
let group: { l: Layer; x: number; y: number }[] = [];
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
  const draws = drawOrder(project).map((e) => e.l).filter((l) => !l.isGroup && !isBone(l) && (pose?.alpha.get(l.id) ?? 0) > 0.05);
  for (let i = draws.length - 1; i >= 0; i--) if (inPoly(p, posedBox(draws[i]))) return draws[i];
  return null;
}
function pickBone(p: { x: number; y: number }): Layer | null {
  if (!project) return null;
  let best: Layer | null = null, bd = 16;
  for (const b of project.layers.filter(isBone)) { const { head, tail } = boneEnds(b); const d = segDist(p, head, tail); if (d < bd) { bd = d; best = b; } }
  return best;
}
function select(id: string | null, additive = false) {
  if (additive && id) {
    if (selection.has(id) && selection.size > 1) { selection.delete(id); if (selected === id) selected = [...selection][selection.size - 1]; }
    else { selection.add(id); selected = id; }
  } else { selection.clear(); if (id) selection.add(id); selected = id; }
  selKey = null;
  renderAll();
}
/** selected layers; when a parent and its child are both selected, only the parent counts for moving */
function selLayers(): Layer[] { return project ? project.layers.filter((l) => selection.has(l.id)) : []; }
function selRoots(): Layer[] { const s = selLayers(); return s.filter((l) => !s.some((o) => o !== l && descendants(o.id).has(l.id))); }

stage.addEventListener('pointerdown', (e) => {
  if ((e.target as HTMLElement).closest('.hud, #empty')) return;
  stage.setPointerCapture(e.pointerId);
  const p = loc(e);
  pts.set(e.pointerId, p);
  if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 }; wasPinch = true; act = null; newBone = null; dragging = false; return; }
  if (!project || e.button !== 0) return;
  if (previewing()) { setPointer(p); return; } // preview: only follow the finger, no editing
  const l = sel();
  const c = toCanvas(p.x, p.y);
  if (tool === 'bone-new') {
    // start the new bone at the selected bone's tip if the finger is close to it
    let x0 = c.x, y0 = c.y;
    if (l && isBone(l)) { const { tail } = boneEnds(l); if (near(p, tail, 24)) { const q = toCanvas(tail.x, tail.y); x0 = q.x; y0 = q.y; } }
    newBone = { x0, y0, x1: c.x, y1: c.y }; act = { kind: 'bone-new', start: p, v0: {} }; dragging = true; return;
  }
  if (editor === 'spine') {
    if (pickParentFor) { const hit = pickBone(p) || pickLayer(p); if (hit && hit.id !== pickParentFor) { tryPickParent(hit); return; } }
    spineDown(e, p); return;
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
    if (!(e.shiftKey || e.ctrlKey || e.metaKey || multiMode) && inPoly(p, posedBox(l))) {
      group = selRoots().filter((x) => x !== l && !isBone(x)).map((x) => ({ l: x, x: propNow(x, 'x'), y: propNow(x, 'y') }));
      act = { kind: 'move', l, start: p, v0: { x: propNow(l, 'x'), y: propNow(l, 'y'), lx: l.x, ly: l.y, px: l.pivot.x, py: l.pivot.y } }; dragging = true; return;
    }
  }
  if (pickParentFor) { const hit = pickBone(p) || pickLayer(p); if (hit && hit.id !== pickParentFor) { tryPickParent(hit); return; } }
  if (tool === 'layer') { const hit = pickLayer(p); if (hit) { select(hit.id, e.shiftKey || e.ctrlKey || e.metaKey || multiMode); return; } }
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
  if (act.kind === 's-rot' || act.kind === 's-tr' || act.kind === 's-sc') { spineMove(p); return; }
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
    if (act.kind === 'bone-head' && !recording) editBoneSetup(l, () => setJoint(l, act!.v0.px + dx, act!.v0.py + dy));
    else {
      setProp(l, 'x', Math.round(act.v0.x + dx)); setProp(l, 'y', Math.round(act.v0.y + dy));
      for (const g of group) {
        const gi = inv(parentWorld(g.l)), a0 = apply(gi, c0.x, c0.y), a1 = apply(gi, c.x, c.y);
        setProp(g.l, 'x', Math.round(g.x + a1.x - a0.x)); setProp(g.l, 'y', Math.round(g.y + a1.y - a0.y));
      }
    }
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
      editBoneSetup(l, () => {
        l.angle = Math.atan2(tip.y - l.pivot.y, tip.x - l.pivot.x);
        l.len = Math.max(8, Math.hypot(tip.x - l.pivot.x, tip.y - l.pivot.y));
      });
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
  } else if (act && act.kind.startsWith('s-')) {
    if (!act.v0.moved) { if (act.v0.empty) select(null); }
    else { changed(); renderAll(); }
  } else if (act) changed();
  act = null; newBone = null; group = []; dragging = false; wasPinch = false; pointer.x = 0; pointer.y = 0;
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
  if (editor === 'spine') {
    const ph = h('div', { class: 'phase-seg' },
      h('button', { class: phase === 'setup' ? 'on setup' : '', onclick: () => setPhase('setup'), title: 'Edit the skeleton and the rest pose' }, 'SETUP'),
      h('button', { class: phase === 'animate' ? 'on animate' : '', onclick: () => setPhase('animate'), title: 'Pose the skeleton over time; every change is keyed' }, 'ANIMATE'));
    const tb = (id: typeof sTool, label: string, key: string) => h('button', { class: 'hbtn' + (sTool === id ? ' on' : ''), title: `${label} (${key})`, onclick: () => setSTool(id) }, `${label}`);
    toolChip.append(ph, tb('rotate', 'Rotate', 'R'), tb('translate', 'Translate', 'T'), tb('scale', 'Scale', 'S'), tb('create', 'Create', 'C'));
    return;
  }
  if (activeTab === 'bones' || tool !== 'layer') {
    toolChip.append(
      h('button', { class: 'hbtn' + (tool === 'bone' ? ' on' : ''), onclick: () => { tool = 'bone'; renderTools(); } }, 'Select / pose bone'),
      h('button', { class: 'hbtn' + (tool === 'bone-new' ? ' on' : ''), onclick: () => { tool = 'bone-new'; renderTools(); toast('Drag on the picture from the joint to the tip. A new bone becomes a child of the selected bone.'); } }, '+ Draw bone'));
  } else toolChip.append(h('span', { class: 'fps' }, multiMode ? 'Select many: tap layers to add or remove' : 'Tap a layer to select (Shift/Ctrl = add) · drag to move · ⟳ rotate · yellow dot = anchor'));
}

// drag & drop files
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => { e.preventDefault(); const f = [...(e.dataTransfer?.files || [])]; if (f.length) importFiles(f); });

// ---------- panels ----------
const render: Record<string, () => void> = {
  layers: renderLayers, properties: renderProperties, bone: () => renderBoneTab(), bind: () => renderBones(), movement: renderMovement, physics: renderPhysics, bones: renderBones, model: renderModel, export: renderExport,
  motion: () => { renderProperties(); renderMovement(); renderPhysics(); },
};
function renderAll() { for (const k of ['layers', 'properties', 'movement', 'bone', 'bind', 'physics', 'model', 'export']) render[k](); renderTools(); }
function changed() { autosave(); snapshotSoon(); }
const byId = (id: string | null) => (id ? project?.layers.find((x) => x.id === id) || null : null);
function descendants(id: string): Set<string> {
  const out = new Set<string>(); let grew = true;
  while (grew) { grew = false; for (const l of project!.layers) if (l.parent && (l.parent === id || out.has(l.parent)) && !out.has(l.id)) { out.add(l.id); grew = true; } }
  return out;
}
function depthOf(l: Layer) { let d = 0, q: Layer | null = l; while (q?.parent && d < 30) { d++; q = byId(q.parent); } return d; }
const kidsOf = (pid: string | null) => project!.layers.filter((x) => (x.parent || null) === pid && !isBone(x));
const hasKids = (l: Layer) => project!.layers.some((x) => x.parent === l.id && !isBone(x));

/** rename in place: Enter or tapping away saves, Esc cancels */
function rename(l: Layer, anchor?: HTMLElement | null) {
  const target = anchor || (bodies.layers.querySelector(`.layer-row[data-id="${l.id}"] .t`) as HTMLElement | null);
  if (!target) { showTab('properties'); setTimeout(() => (bodies.properties.querySelector('.name-input') as HTMLInputElement | null)?.select(), 30); return; }
  const inp = h('input', { type: 'text', class: 'inline-name', value: l.name, enterkeyhint: 'done' });
  let done = false;
  const finish = (save: boolean) => {
    if (done) return; done = true;
    if (save) { const v = inp.value.trim(); if (v && v !== l.name) { l.name = v; changed(); } }
    renderAll();
  };
  inp.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); finish(true); } else if (e.key === 'Escape') finish(false); });
  inp.addEventListener('blur', () => finish(true));
  inp.addEventListener('click', (e) => e.stopPropagation());
  inp.addEventListener('pointerdown', (e) => e.stopPropagation());
  target.replaceWith(inp);
  inp.focus(); inp.select();
}
function removeNode(l: Layer) {
  const p = project!;
  for (const x of p.layers) {
    if (x.parent === l.id) x.parent = l.parent;
    if (x.skin) x.skin = x.skin.filter((id) => id !== l.id);
  }
  p.layers.splice(p.layers.indexOf(l), 1);
  selection.delete(l.id);
  if (selected === l.id) selected = [...selection][0] || null;
}
function parentOptions(l: Layer) {
  const banned = descendants(l.id); banned.add(l.id);
  return project!.layers.filter((x) => !banned.has(x.id));
}

// ----- order in the array = order among siblings (top of the list = behind, like Remix) -----
function blockOf(l: Layer): Layer[] {
  const d = descendants(l.id);
  return project!.layers.filter((x) => x.id === l.id || d.has(x.id));
}
function takeBlock(l: Layer): Layer[] { const arr = project!.layers; const b = blockOf(l); for (const x of b) arr.splice(arr.indexOf(x), 1); return b; }
function putLast(l: Layer) { const b = takeBlock(l); project!.layers.push(...b); }
function putBefore(l: Layer, target: Layer) {
  if (blockOf(l).includes(target)) return;
  const b = takeBlock(l), arr = project!.layers;
  const i = Math.min(...blockOf(target).map((x) => arr.indexOf(x)));
  arr.splice(i, 0, ...b);
}
function putAfter(l: Layer, target: Layer) {
  if (blockOf(l).includes(target)) return;
  const b = takeBlock(l), arr = project!.layers;
  const i = Math.max(...blockOf(target).map((x) => arr.indexOf(x)));
  arr.splice(i + 1, 0, ...b);
}
/** move up (-1, further behind) or down (+1, more in front) among its siblings */
function stepOrder(l: Layer, dir: 1 | -1) {
  const sib = kidsOf(l.parent || null);
  const i = sib.indexOf(l), j = i + dir;
  if (j < 0 || j >= sib.length) return;
  if (dir < 0) putBefore(l, sib[j]); else putAfter(l, sib[j]);
}

// PNGTuber+ style: "Set parent", then tap the new parent (in the list or on the stage)
let pickParentFor: string | null = null;
const pickBanner = h('div', { class: 'pick-banner', hidden: true });
function startPickParent() {
  const l = sel();
  if (!l) { toast('Select the layer that should follow first'); return; }
  pickParentFor = l.id;
  pickBanner.hidden = false;
  const n = selRoots().length;
  pickBanner.replaceChildren(h('span', null, n > 1 ? `Tap the new parent for the ${n} selected layers` : `Tap the new parent for "${l.name}"`), h('button', { class: 'btn small', onclick: () => endPickParent() }, 'Cancel'));
  renderLayers();
}
function endPickParent() { pickParentFor = null; pickBanner.hidden = true; renderLayers(); }
/** returns true when the tap was used to choose a parent */
function tryPickParent(target: Layer | null): boolean {
  if (!pickParentFor || !project) return false;
  const child = byId(pickParentFor);
  pickParentFor = null; pickBanner.hidden = true;
  if (!child || !target) { renderLayers(); return true; }
  const movers = selection.has(child.id) ? selRoots() : [child];
  setParentMany(movers, target);
  return true;
}
/** make target the parent; the moved layers go to the bottom of its children (drawn in front of them) */
function setParentMany(list: Layer[], target: Layer | null) {
  const ok = list.filter((c) => !(target && (target.id === c.id || descendants(c.id).has(target.id))));
  if (!ok.length) { toast("Can't: that would make a loop", true); renderLayers(); return; }
  for (const c of ok) {
    c.parent = target ? target.id : null; if (target && isBone(target)) c.skin = undefined; putLast(c);
    if (target && isBone(target) && isBone(c)) connectToParent(c);
  }
  sim.reset(); changed(); renderAll();
  toast(target ? `${ok.length > 1 ? `${ok.length} layers` : ok[0].name} → child of ${target.name}` : `${ok.length > 1 ? `${ok.length} layers are` : `${ok[0].name} is`} top level now`);
}
function setParent(child: Layer, target: Layer | null) { setParentMany([child], target); }
function groupIntoFolder() {
  const p = project!;
  const list = selRoots().filter((l) => !isBone(l));
  const first = list[0] || null;
  const boxes = list.length ? list : p.layers.filter((l) => !l.isGroup && !isBone(l));
  const x0 = Math.min(...boxes.map((k) => k.x)), y0 = Math.min(...boxes.map((k) => k.y));
  const x1 = Math.max(...boxes.map((k) => k.x + k.w)), y1 = Math.max(...boxes.map((k) => k.y + k.h));
  const f: Layer = { id: uid(), name: 'folder', parent: first ? first.parent : null, isGroup: true, kind: 'folder', x: x0, y: y0, w: x1 - x0, h: y1 - y0, opacity: 1, visible: true, clip: false, blend: 'normal', pivot: { x: Math.round((x0 + x1) / 2), y: Math.round((y0 + y1) / 2) }, depth: 0, behaviors: [], mv: defaultMovement(), z: 0 };
  if (first) p.layers.splice(p.layers.indexOf(first), 0, f); else p.layers.push(f);
  for (const l of list) l.parent = f.id;
  for (const l of list) putLast(l);
  selection.clear(); selection.add(f.id); selected = f.id;
  sim.reset(); changed(); renderAll();
  toast(list.length ? `Put ${list.length} layer${list.length > 1 ? 's' : ''} in a new folder` : 'New folder');
}
async function duplicateSelected() {
  const p = project!;
  const made: string[] = [];
  for (const root of selRoots()) {
    const block = blockOf(root);
    const map = new Map<string, string>();
    for (const x of block) map.set(x.id, uid());
    const copies = block.map((x) => {
      const c: Layer = JSON.parse(JSON.stringify(x));
      c.id = map.get(x.id)!;
      c.parent = x.id === root.id ? x.parent : map.get(x.parent!) || x.parent;
      if (x.id === root.id) c.name = `${x.name} copy`;
      return c;
    });
    for (const c of copies) { const src = [...map.entries()].find(([, v]) => v === c.id)![0]; if (blobs[src]) { blobs[c.id] = blobs[src]; await renderer.setImage(c.id, blobs[c.id]); } }
    const i = Math.max(...block.map((x) => p.layers.indexOf(x)));
    p.layers.splice(i + 1, 0, ...copies);
    made.push(copies[0].id);
  }
  if (!made.length) return;
  selection.clear(); made.forEach((id) => selection.add(id)); selected = made[made.length - 1];
  changed(); renderAll(); toast(`Duplicated ${made.length}`);
}
function deleteSelected() {
  const list = selLayers();
  if (!list.length) return;
  for (const l of list) if (project!.layers.includes(l)) removeNode(l);
  selection.clear(); selected = null;
  sim.reset(); changed(); renderAll();
}

// Remix style: drag a row onto another row to make it the parent, or between rows to reorder
let rowDrag: { id: string; ghost: HTMLElement; target: HTMLElement | null; where: 'in' | 'above' | 'below' | null } | null = null;
function startRowDrag(e: PointerEvent, l: Layer, row: HTMLElement) {
  e.preventDefault(); e.stopPropagation();
  const movers = selection.has(l.id) ? selRoots() : [l];
  const ghost = h('div', { class: 'drag-ghost' }, movers.length > 1 ? `${movers.length} layers` : l.name);
  document.body.append(ghost);
  rowDrag = { id: l.id, ghost, target: null, where: null };
  row.classList.add('dragging');
  const move = (ev: PointerEvent) => {
    if (!rowDrag) return;
    ghost.style.left = `${ev.clientX + 12}px`; ghost.style.top = `${ev.clientY + 8}px`;
    document.querySelectorAll('.drop-in,.drop-above,.drop-below').forEach((x) => x.classList.remove('drop-in', 'drop-above', 'drop-below'));
    const hit = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
    const el = hit?.closest('.layer-row') as HTMLElement | null;
    const topZone = hit?.closest('.drop-top') as HTMLElement | null;
    rowDrag.target = el && !movers.some((m) => m.id === el.dataset.id) ? el : null; rowDrag.where = null;
    if (topZone) { rowDrag.where = 'in'; topZone.classList.add('drop-in'); rowDrag.target = topZone; return; }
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
    if (d.target.classList.contains('drop-top')) { setParentMany(movers, null); return; }
    const target = byId(d.target.dataset.id || null);
    if (!target) { renderLayers(); return; }
    if (d.where === 'in') { setParentMany(movers, target); return; }
    // reorder next to the target, as its sibling
    const ok = movers.filter((m) => !descendants(m.id).has(target.id));
    for (const m of ok) m.parent = target.parent;
    if (d.where === 'above') for (const m of ok) putBefore(m, target);
    else for (const m of [...ok].reverse()) putAfter(m, target);
    sim.reset(); changed(); renderAll();
  };
  window.addEventListener('pointermove', move); window.addEventListener('pointerup', upFn); window.addEventListener('pointercancel', upFn);
  move(e);
}

function iconBtn(label: string, title: string, on: () => void, opts: { disabled?: boolean; cls?: string } = {}) {
  return h('button', { class: 'tool-btn' + (opts.cls ? ' ' + opts.cls : ''), title, 'aria-label': title, disabled: !!opts.disabled, onclick: on }, label);
}
let lastRowTap = { id: '', t: 0 };
function renderLayers() {
  if (editor === 'spine') { renderTree(); return; }
  const b = bodies.layers; b.replaceChildren();
  b.append(h('h2', null, 'Layers'), h('p', { class: 'note' }, 'Same as PNGTuber Remix: the top of the list is drawn at the back, the bottom in front. Drag ⠿ onto a layer or folder to make it the parent (the layer goes to the bottom of its children), or between rows to reorder. A parent is drawn behind its children; use Z Order in Properties to put a parent in front of some of its children. Shift/Ctrl-click (or "Many" on iPad) selects several layers. Double-click a name to rename; Enter saves.'));
  if (!project) { b.append(h('p', { class: 'status' }, 'Import an illustration to see its layers.')); return; }
  const p = project;
  const l0 = sel();
  const n = selection.size;
  b.append(h('div', { class: 'tool-row' },
    iconBtn('+ Folder', n > 1 ? 'Put the selected layers in a new folder' : 'New folder (the selected layer goes inside)', groupIntoFolder),
    iconBtn('Rename', 'Rename (Enter saves)', () => l0 && rename(l0), { disabled: !l0 }),
    iconBtn('Duplicate', 'Duplicate the selected layers with their children', () => duplicateSelected(), { disabled: !n }),
    iconBtn('Delete', 'Delete the selected layers (children move up a level)', deleteSelected, { disabled: !n, cls: 'danger' })),
    h('div', { class: 'tool-row' },
      iconBtn('Set parent', 'Then tap the new parent in the list or on the picture', () => (pickParentFor ? endPickParent() : startPickParent()), { disabled: !l0, cls: pickParentFor ? 'on' : '' }),
      iconBtn('Unlink', 'Remove from its parent (top level)', () => setParentMany(selRoots(), null), { disabled: !selLayers().some((l) => l.parent) }),
      iconBtn('▲', 'Move up the list (further behind)', () => { for (const l of selRoots()) stepOrder(l, -1); changed(); renderAll(); }, { disabled: !n }),
      iconBtn('▼', 'Move down the list (more in front)', () => { for (const l of [...selRoots()].reverse()) stepOrder(l, 1); changed(); renderAll(); }, { disabled: !n }),
      iconBtn(multiMode ? 'Many ✓' : 'Many', 'Select many: each tap adds or removes a layer', () => { multiMode = !multiMode; renderLayers(); renderTools(); }, { cls: multiMode ? 'on' : '' })),
    pickBanner);
  if (n > 1) b.append(h('div', { class: 'sel-count' }, `${n} selected`, h('button', { class: 'linkish', onclick: () => select(null) }, 'clear')));
  const rows: Layer[] = [];
  const walk = (parent: string | null, guard = 0) => { for (const l of kidsOf(parent)) { rows.push(l); if (!l.collapsed && guard < 30) walk(l.id, guard + 1); } };
  walk(null);
  for (const bn of p.layers.filter(isBone)) walk(bn.id);
  const list = h('div', { class: 'layer-list' + (pickParentFor ? ' picking' : '') });
  list.append(h('div', { class: 'drop-top' }, 'Drop here = top level'));
  for (const l of rows) {
    const par = byId(l.parent);
    const kids = hasKids(l);
    const twisty = kids ? h('button', { class: 'twisty', title: l.collapsed ? 'Open' : 'Close', 'aria-label': l.collapsed ? 'Open folder' : 'Close folder' }, l.collapsed ? '▸' : '▾') : h('span', { class: 'twisty-sp' });
    twisty.addEventListener('click', (e) => { e.stopPropagation(); l.collapsed = !l.collapsed; autosave(); renderLayers(); });
    twisty.addEventListener('dblclick', (e) => e.stopPropagation());
    const mvTag = motionTag(l);
    const name = h('span', { class: 't' }, (l.isGroup ? '📁 ' : '') + l.name, par && isBone(par) ? h('small', { class: 'muted' }, ` → ${par.name}`) : null);
    const handle = h('span', { class: 'handle', title: 'Drag onto a layer to make it the parent, or between rows to reorder' }, '⠿');
    const zb = l.z ? h('small', { class: 'zbadge', title: 'Z Order' }, `z${l.z > 0 ? '+' : ''}${l.z}`) : null;
    const row = h('div', { class: 'list-item layer-row' + (selection.has(l.id) ? (selected === l.id ? ' on' : ' on2') : '') + (pickParentFor === l.id ? ' picking-self' : ''), 'data-id': l.id, style: `padding-left:${2 + depthOf(l) * 14}px` }, handle, twisty, name, zb, mvTag ? h('small', { class: 'tag' }, mvTag) : null);
    handle.addEventListener('pointerdown', (e) => startRowDrag(e, l, row));
    row.onclick = (e) => {
      if (tryPickParent(l)) return;
      // double click / double tap on the name = rename (the list re-renders after the first click, so time it ourselves)
      const now = performance.now(), dbl = lastRowTap.id === l.id && now - lastRowTap.t < 450;
      lastRowTap = { id: l.id, t: now };
      const add = e.shiftKey || e.ctrlKey || e.metaKey || multiMode;
      if (dbl && !add) { lastRowTap = { id: '', t: 0 }; rename(l); return; }
      select(l.id, add);
    };
    const eye = h('button', { class: 'mini eye' + (l.visible ? ' on' : ''), title: 'Show / hide', 'aria-label': 'Show or hide' }, l.visible ? '👁' : '—');
    eye.onclick = (e) => { e.stopPropagation(); l.visible = !l.visible; changed(); renderLayers(); };
    row.append(eye);
    list.append(row);
  }
  b.append(list);
}
function motionTag(l: Layer) {
  const m = l.mv, t2: string[] = [];
  if (m) { if (m.xAmp || m.yAmp) t2.push('move'); if (m.rotDeg || m.autoRot) t2.push('rot'); if (m.drag) t2.push('drag'); if (m.turnAmp || m.nodAmp) t2.push('3D'); if (m.scaleAmp) t2.push('pulse'); }
  for (const b of l.behaviors) t2.push(BEHAVIORS.find((d) => d.type === b.type)?.label.split(' ')[0].toLowerCase() || b.type);
  if (l.physics?.on) t2.push('phys');
  if (l.skin?.length) t2.push('mesh');
  if (l.keys && Object.values(l.keys).some((k) => k?.length)) t2.push('◆');
  return t2.join(' · ');
}

// ----- small form helpers (number box + slider, like Remix) -----
let syncPivotInputs = () => {};
function slider(label: string, min: number, max: number, step: number, get: () => number, set: (v: number) => void, unit = '', extra?: Node | null) {
  const num = h('input', { type: 'number', class: 'num', step, value: +get().toFixed(3) });
  const r = h('input', { type: 'range', min, max, step, value: get() });
  r.oninput = () => { set(+r.value); num.value = String(+(+r.value).toFixed(3)); changed(); };
  num.oninput = () => { if (num.value === '' || isNaN(+num.value)) return; set(+num.value); r.value = num.value; changed(); };
  num.addEventListener('keydown', (e) => { if (e.key === 'Enter') num.blur(); });
  return h('div', { class: 'srow' }, h('span', { class: 'slabel' }, label, unit ? h('small', null, ` ${unit}`) : null), num, r, extra || h('span', { class: 'srev-sp' }));
}
function revBtn(title: string, on: () => void) {
  return h('button', { class: 'srev', title, 'aria-label': title, onclick: () => on() }, '⇄');
}
function section(title: string, help: string | null, ...kids: (Node | null)[]) {
  return h('section', { class: 'insp' }, h('h3', null, title), help ? h('p', { class: 'note' }, help) : null, ...kids);
}
function numField(label: string, get: () => number, set: (v: number) => void, step = 1) {
  const inp = h('input', { type: 'number', step, value: Math.round(get() * 100) / 100 });
  inp.oninput = () => { if (inp.value === '' || isNaN(+inp.value)) return; set(+inp.value); changed(); };
  inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); });
  return h('label', { class: 'field' }, label, inp);
}
function check(label: string, get: () => boolean, set: (v: boolean) => void, after?: () => void) {
  return h('label', { class: 'check box' }, h('input', { type: 'checkbox', checked: get(), onchange: (e: any) => { set(e.target.checked); changed(); after?.(); } }), label);
}
function parentSelect(l: Layer) {
  const opts = parentOptions(l);
  const s = h('select', null, h('option', { value: '', selected: !l.parent }, '— none (top level) —'),
    ...opts.map((o) => h('option', { value: o.id, selected: o.id === l.parent }, (isBone(o) ? '🦴 ' : o.isGroup ? '📁 ' : '') + o.name)));
  s.onchange = () => setParent(l, byId(s.value || null));
  return s;
}
function inspHead(l: Layer, b: HTMLElement) {
  const n = selection.size;
  const nameIn = h('input', { type: 'text', class: 'name-input', value: l.name, enterkeyhint: 'done' });
  const save = () => { const v = nameIn.value.trim(); if (v && v !== l.name) { l.name = v; changed(); renderLayers(); } };
  nameIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); nameIn.blur(); } else if (e.key === 'Escape') { nameIn.value = l.name; nameIn.blur(); } });
  nameIn.addEventListener('blur', save);
  b.append(h('div', { class: 'insp-head' }, h('span', { class: 'kind' }, isBone(l) ? '🦴' : l.isGroup ? '📁' : '🖼'), nameIn));
  if (n > 1) b.append(h('div', { class: 'multi-note' }, `${n} layers selected: changes here apply to all of them`));
}

// ----- Properties (Remix: Layout, Visibility, Reaction) -----
function renderProperties() {
  const b = bodies.properties; b.replaceChildren();
  (render as any).motionValues = () => {};
  syncPivotInputs = () => {};
  const l = sel();
  if (!project || !l) { b.append(h('p', { class: 'status' }, project ? 'Select a layer (in the list on the left or on the picture).' : 'Import an illustration first.')); return; }
  inspHead(l, b);
  // layout: position / rotation / size are the pose (keyframes while ● Record is on)
  const inputs: Partial<Record<Prop, HTMLInputElement>> = {};
  const pf = (label: string, prop: Prop, step: number) => {
    const inp = h('input', { type: 'number', step, value: +propNow(l, prop).toFixed(2) });
    inp.oninput = () => { if (inp.value === '' || isNaN(+inp.value)) return; setProp(l, prop, +inp.value); changed(); };
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); });
    inputs[prop] = inp;
    const keyed = !!l.keys?.[prop]?.length;
    return h('label', { class: 'field' + (keyed ? ' keyed' : '') }, `${label}${keyed ? ' ◆' : ''}`, inp);
  };
  (render as any).motionValues = () => { for (const pr of PROPS) { const i = inputs[pr.id]; if (i && document.activeElement !== i) i.value = String(+propNow(l, pr.id).toFixed(2)); } };
  const zIn = h('input', { type: 'number', step: 1, value: l.z || 0 });
  const setZ = (v: number) => { for (const x of selLayers()) x.z = Math.round(v); zIn.value = String(Math.round(v)); changed(); renderLayers(); };
  zIn.oninput = () => { if (zIn.value !== '' && !isNaN(+zIn.value)) setZ(+zIn.value); };
  zIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') zIn.blur(); });
  const zField = h('label', { class: 'field' }, 'Z Order', h('div', { class: 'zrow' }, h('button', { class: 'mini', onclick: () => setZ((l.z || 0) - 1), 'aria-label': 'Z minus' }, '−'), zIn, h('button', { class: 'mini', onclick: () => setZ((l.z || 0) + 1), 'aria-label': 'Z plus' }, '+')));
  b.append(section('Layout', 'Pos, Rotation and Size are the resting pose. With ● Record on, changing them adds a keyframe at the playhead (◆). Z Order decides who is in front, freely: it is added to the parent\'s Z, and a child with a lower Z than its parent (for example −1) is drawn behind the parent. Use it to put a body in front of a back-hair child. Offset is the anchor the layer rotates and bends around (the yellow dot).',
    h('div', { class: 'grid2' }, pf('Pos-X', 'x', 1), pf('Pos-Y', 'y', 1), zField, pf('Rotation', 'rot', 1)),
    !isBone(l) ? h('div', { class: 'grid2' }, numField('Offset-X', () => l.pivot.x, (v) => (l.pivot.x = v)), numField('Offset-Y', () => l.pivot.y, (v) => (l.pivot.y = v))) : null,
    !isBone(l) ? h('div', { class: 'chips small-chips' }, ...([['Top', 0.5, 0.02], ['Center', 0.5, 0.5], ['Bottom', 0.5, 0.98], ['Left', 0.02, 0.5], ['Right', 0.98, 0.5]] as const).map(([t2, fx, fy]) => h('button', { class: 'chip', onclick: () => { l.pivot = { x: Math.round(l.x + l.w * fx), y: Math.round(l.y + l.h * fy) }; changed(); renderProperties(); } }, `Anchor ${t2}`))) : null,
    h('div', { class: 'grid2' }, pf('Size-X', 'sx', 0.01), pf('Size-Y', 'sy', 0.01), pf('Turn Y (3D)', 'ry', 1), pf('Turn X (3D)', 'rx', 1)),
    h('div', { class: 'row wrap' }, h('button', { class: 'btn small', onclick: () => { keyAll(l); changed(); renderAll(); } }, '◆ Key all here'), h('button', { class: 'btn small danger', onclick: () => { l.keys = {}; changed(); renderAll(); toast('Keyframes cleared'); } }, 'Clear keyframes'))));
  // keep the anchor inputs in step with dragging the yellow dot
  const offs = b.querySelectorAll<HTMLInputElement>('.insp .grid2:nth-of-type(2) input');
  syncPivotInputs = () => { if (offs[0]) { offs[0].value = String(Math.round(l.pivot.x)); offs[1].value = String(Math.round(l.pivot.y)); } };
  if (!isBone(l)) {
    const blend = h('select', { onchange: (e: any) => { for (const x of selLayers()) x.blend = e.target.value; changed(); } }, ...['normal', 'multiply', 'screen', 'add'].map((v) => h('option', { value: v, selected: l.blend === v }, v[0].toUpperCase() + v.slice(1))));
    b.append(section('Visibility', 'Clip children = the children only show where this layer has paint (Remix). Clip to layer below = the Photoshop/Clip Studio clipping from your PSD. Flip mirrors the layer and its children.',
      h('div', { class: 'grid2' }, check('Visible', () => l.visible, (v) => { for (const x of selLayers()) x.visible = v; }, renderLayers), h('label', { class: 'field' }, 'Blend', blend)),
      slider('Opacity', 0, 1, 0.01, () => propNow(l, 'op'), (v) => { for (const x of selLayers()) setProp(x, 'op', v); }),
      h('div', { class: 'grid2' },
        check('Flip Horizontally', () => !!l.flipX, (v) => { for (const x of selLayers()) x.flipX = v; }),
        check('Flip Vertically', () => !!l.flipY, (v) => { for (const x of selLayers()) x.flipY = v; }),
        check('Clip Children', () => !!l.clipChildren, (v) => { for (const x of selLayers()) x.clipChildren = v; }),
        !l.isGroup ? check('Clip to layer below', () => l.clip, (v) => { for (const x of selLayers()) x.clip = v; }) : h('span'))));
    // reaction (Should Blink / Should Talk), stored as blink/talk motions
    const blinkB = l.behaviors.find((x) => x.type === 'blink');
    const blinkSel = h('select', null, ...[['', 'Disabled'], ['squash', 'Squash shut (whole eye)'], ['open', 'Eye open: hide while blinking'], ['closed', 'Eye closed: show while blinking']].map(([v, t2]) => h('option', { value: v, selected: (blinkB?.role || '') === v }, t2)));
    blinkSel.onchange = () => { for (const x of selLayers()) { x.behaviors = x.behaviors.filter((y) => y.type !== 'blink'); if (blinkSel.value) x.behaviors.push({ ...defaultBehavior('blink'), role: blinkSel.value as any }); } changed(); renderLayers(); };
    const talkB = l.behaviors.find((x) => x.type === 'talk');
    const talkSel = project.remix
      ? h('select', null, ...[['', 'Disabled'], ['open', 'Show while talking (mouth open)'], ['closed', 'Show while quiet (mouth closed)']].map(([v, t2]) => h('option', { value: v, selected: (l.speak || '') === v }, t2)))
      : h('select', null, h('option', { value: '', selected: !talkB }, 'Disabled'), h('option', { value: '1', selected: !!talkB }, 'Cycle my children (mouth shapes)'));
    talkSel.onchange = () => {
      if (project!.remix) { for (const x of selLayers()) x.speak = (talkSel.value || undefined) as any; changed(); renderLayers(); return; }
      l.behaviors = l.behaviors.filter((y) => y.type !== 'talk'); if (talkSel.value) l.behaviors.push(defaultBehavior('talk')); changed(); renderProperties(); renderLayers();
    };
    b.append(section('Reaction', 'Should Blink: for eyes. Put the open and closed eye in a folder and set the open one to "Eye open" and the closed one to "Eye closed", or set a whole eye to "Squash shut". Blinks per loop are set in Model. Should Talk: the children of this layer (mouth shapes) take turns. Depth: how far the layer shifts when the character looks around (front parts +, back hair −).',
      h('label', { class: 'field' }, 'Should Blink', blinkSel),
      h('label', { class: 'field' }, 'Should Talk', talkSel),
      talkB ? slider('Mouth frames per second', 1, 30, 1, () => talkB.amp, (v) => (talkB.amp = v)) : null,
      slider('Depth', -1, 1, 0.05, () => l.depth, (v) => { for (const x of selLayers()) x.depth = v; })));
  }
  b.append(section('Parent', null, h('label', { class: 'field' }, 'Follows', parentSelect(l))));
}

// ----- Movement (Remix: X-Y Movements, Follow Through, Rotation) + simple presets -----
let clip: { mv: Movement; behaviors: Behavior[]; physics?: Layer['physics'] } | null = null;
function copyMotion() {
  const l = sel(); if (!l) return;
  clip = JSON.parse(JSON.stringify({ mv: l.mv || defaultMovement(), behaviors: l.behaviors.filter((x) => x.type !== 'talk'), physics: l.physics }));
  toast(`Copied the motion and physics of ${l.name}`);
  renderMovement(); renderPhysics();
}
function pasteMotion(mirror: boolean) {
  if (!clip) { toast('Copy a layer\'s motion first'); return; }
  const list = selLayers(); if (!list.length) return;
  for (const l of list) {
    const c = JSON.parse(JSON.stringify(clip)) as NonNullable<typeof clip>;
    if (mirror) {
      c.mv.xAmp = -c.mv.xAmp; c.mv.rotDeg = -c.mv.rotDeg; c.mv.rotSpeed = -c.mv.rotSpeed; c.mv.turnAmp = -c.mv.turnAmp;
      const mn = c.mv.rotMin; c.mv.rotMin = -c.mv.rotMax; c.mv.rotMax = -mn;
      for (const b of c.behaviors) if (b.type === 'bend' || b.type === 'sway') b.amp = -b.amp;
    }
    l.mv = c.mv;
    l.behaviors = [...c.behaviors, ...l.behaviors.filter((x) => x.type === 'talk')];
    if (c.physics) l.physics = c.physics; else if (l.physics) l.physics.on = false;
  }
  sim.reset(); changed(); renderAll();
  toast(`Pasted${mirror ? ' (mirrored)' : ''} onto ${list.length} layer${list.length > 1 ? 's' : ''}`);
}
function copyBar() {
  const n = selection.size;
  return h('div', { class: 'tool-row copy-bar' },
    iconBtn('Copy', 'Copy all motion and physics settings of this layer (Ctrl+C)', copyMotion),
    iconBtn(n > 1 ? `Paste to ${n}` : 'Paste', 'Paste the copied motion and physics onto the selected layers (Ctrl+V)', () => pasteMotion(false), { disabled: !clip }),
    iconBtn('Paste mirrored', 'Paste with left and right reversed (for the other ear, the other side of the hair…)', () => pasteMotion(true), { disabled: !clip }),
    iconBtn('Reset', 'Remove all automatic motion from the selected layers', () => { for (const x of selLayers()) { x.mv = defaultMovement(); x.behaviors = x.behaviors.filter((y) => y.type === 'blink' || y.type === 'talk'); } sim.reset(); changed(); renderAll(); }, { cls: 'danger' }));
}
type Preset = { id: string; label: string; help: string; apply: (l: Layer, p: Project, i: number) => void };
const PRESETS: Preset[] = [
  { id: 'breathe', label: 'Breathe', help: 'Chest rises and falls', apply: (l) => addB(l, { ...defaultBehavior('breathe'), amp: 1.5 }) },
  { id: 'float', label: 'Float', help: 'Drifts up and down', apply: (l, p) => { l.mv!.yAmp = -Math.round(p.height * 0.015); l.mv!.yFreq = 1; } },
  { id: 'bounce', label: 'Bounce', help: 'Hops with squash', apply: (l) => addB(l, { ...defaultBehavior('bounce') }) },
  { id: 'sway', label: 'Sway', help: 'Rocks around the anchor', apply: (l) => { l.mv!.rotDeg = 5; l.mv!.rotFreq = 1; } },
  { id: 'hair', label: 'Hair sway', help: 'Bends like a strand (anchor at the root)', apply: (l, _p, i) => addB(l, { ...defaultBehavior('bend'), phase: (i * 0.08) % 1 }) },
  { id: 'jelly', label: 'Jelly', help: 'Squishes wider and taller', apply: (l) => addB(l, { ...defaultBehavior('wobble') }) },
  { id: 'slidex', label: 'Slide ↔', help: 'Moves left and right', apply: (l, p) => { l.mv!.xAmp = Math.round(p.width * 0.02); l.mv!.xFreq = 1; } },
  { id: 'slidey', label: 'Slide ↕', help: 'Moves up and down', apply: (l, p) => { l.mv!.yAmp = Math.round(p.height * 0.02); l.mv!.yFreq = 1; } },
  { id: 'spin', label: 'Spin', help: 'Turns all the way round', apply: (l) => { l.mv!.autoRot = true; l.mv!.rotSpeed = 1; } },
  { id: 'pulse', label: 'Pulse', help: 'Grows and shrinks', apply: (l) => { l.mv!.scaleAmp = 6; l.mv!.scaleFreq = 2; } },
  { id: 'turn', label: 'Turn ↔ (3D)', help: 'Looks left and right', apply: (l) => { l.mv!.turnAmp = 20; l.mv!.turnFreq = 1; } },
  { id: 'nod', label: 'Nod ↕ (3D)', help: 'Looks up and down', apply: (l) => { l.mv!.nodAmp = 15; l.mv!.nodFreq = 1; } },
];
function addB(l: Layer, b: Behavior) { l.behaviors = l.behaviors.filter((x) => x.type !== b.type); l.behaviors.push(b); }
function mvAll(key: keyof Movement, v: number | boolean) { for (const x of selLayers()) { x.mv = x.mv || defaultMovement(); (x.mv as any)[key] = v; } }
function renderMovement() {
  const b = bodies.movement; b.replaceChildren();
  const l = sel();
  if (!project || !l) { b.append(h('p', { class: 'status' }, project ? 'Select a layer first.' : 'Import an illustration first.')); return; }
  const p = project;
  l.mv = l.mv || defaultMovement();
  const m = l.mv;
  inspHead(l, b);
  b.append(copyBar());
  const pre = h('div', { class: 'preset-grid' });
  PRESETS.forEach((pr) => pre.append(h('button', { class: 'preset', title: pr.help, onclick: () => { selLayers().forEach((x, i) => { x.mv = x.mv || defaultMovement(); pr.apply(x, p, i); }); sim.reset(); changed(); renderAll(); toast(`${pr.label} → ${selection.size} layer${selection.size > 1 ? 's' : ''}`); } }, pr.label)));
  b.append(section('Quick motions', 'One tap adds a ready-made motion to every selected layer. Then fine-tune it with the sliders below. Every motion repeats a whole number of times per loop (Freq), so the GIF loops without a jump.', pre));
  const W = p.width, H = p.height;
  const R = !!p.remix; // Remix file: Freq in Remix units (speed), not repeats per loop
  const fq = (label: string, key: keyof Movement) => R ? slider(label, 0, 20, 0.01, () => (m as any)[key], (v) => mvAll(key, v)) : slider(label, 1, 12, 1, () => (m as any)[key], (v) => mvAll(key, v));
  const rev = (keys: (keyof Movement)[]) => revBtn('Reverse direction', () => { for (const x of selLayers()) { x.mv = x.mv || defaultMovement(); for (const k of keys) (x.mv as any)[k] = -(x.mv as any)[k]; } changed(); renderMovement(); });
  b.append(section('X-Y Movements', 'Sine-wave movement like Remix. X-Amp / Y-Amp = how far (in pixels), Freq = how many times per loop. ⇄ reverses the direction. Negative Y goes up first.',
    slider('X-Amp', -Math.round(W / 4), Math.round(W / 4), 1, () => m.xAmp, (v) => mvAll('xAmp', v), 'px', rev(['xAmp'])),
    fq('X-Freq', 'xFreq'),
    slider('Y-Amp', -Math.round(H / 4), Math.round(H / 4), 1, () => m.yAmp, (v) => mvAll('yAmp', v), 'px', rev(['yAmp'])),
    fq('Y-Freq', 'yFreq')));
  b.append(section('Follow Through', 'Drag = weight: the layer trails behind when it or its parent moves (higher = heavier). Stretch = squash and stretch while moving up and down (needs Y-Amp).',
    slider('Drag', 0, R ? 30 : 10, 0.1, () => m.drag, (v) => mvAll('drag', v)),
    slider('Stretch', R ? -5 : 0, R ? 5 : 50, R ? 0.01 : 1, () => m.stretch, (v) => mvAll('stretch', v), R ? '' : '%'),
    R ? slider('Rot. Drag', -30, 30, 0.5, () => l.remix?.rdrag ?? 0, (v) => { for (const x of selLayers()) if (x.remix) { x.remix.rdrag = v; x.physics = v ? { ...(x.physics || defaultPhysics()), on: true, inertia: Math.max(-5, Math.min(5, v * 0.25)) } : x.physics ? { ...x.physics, on: false } : undefined; } sim.reset(); }) : null));
  b.append(section('Rotation', 'Rot-Degree = how far it swings around the anchor, Rot-Freq = swings per loop. Min/Max limit the angle. Auto Rotation spins all the way round; Rot-Speed = turns per loop (negative = the other way).',
    slider('Rot-Degree', -90, 90, 0.5, () => m.rotDeg, (v) => mvAll('rotDeg', v), '°', rev(['rotDeg', 'rotSpeed'])),
    fq('Rot-Freq', 'rotFreq'),
    slider('Min-Rot', -180, 0, 1, () => m.rotMin, (v) => mvAll('rotMin', v), '°'),
    slider('Max-Rot', 0, 180, 1, () => m.rotMax, (v) => mvAll('rotMax', v), '°'),
    check('Auto Rotation', () => m.autoRot, (v) => mvAll('autoRot', v), renderLayers),
    m.autoRot ? (R ? slider('Rot-Speed', -0.5, 0.5, 0.001, () => m.rotSpeed, (v) => mvAll('rotSpeed', v)) : slider('Rot-Speed', -6, 6, 1, () => m.rotSpeed, (v) => mvAll('rotSpeed', v || 1), 'turns')) : null));
  b.append(section('Scale & 3D turn', 'Scale-Amp makes it pulse bigger and smaller. Turn = left-right 3D turn (Y axis), Nod = up-down (X axis): the layer narrows like it turns, and children with Depth slide for a parallax effect.',
    slider('Scale-Amp', -30, 30, 0.5, () => m.scaleAmp, (v) => mvAll('scaleAmp', v), '%', rev(['scaleAmp'])),
    slider('Scale-Freq', 1, 12, 1, () => m.scaleFreq, (v) => mvAll('scaleFreq', v)),
    slider('Turn-Amp', -60, 60, 1, () => m.turnAmp, (v) => mvAll('turnAmp', v), '°', rev(['turnAmp'])),
    slider('Turn-Freq', 1, 12, 1, () => m.turnFreq, (v) => mvAll('turnFreq', v)),
    slider('Nod-Amp', -60, 60, 1, () => m.nodAmp, (v) => mvAll('nodAmp', v), '°', rev(['nodAmp'])),
    slider('Nod-Freq', 1, 12, 1, () => m.nodFreq, (v) => mvAll('nodFreq', v))));
  b.append(section('Timing', 'Shifts when this layer\'s motion starts, so neighbours (hair strands, ears) don\'t move in perfect sync.',
    slider('Offset', 0, 1, 0.01, () => m.phase, (v) => mvAll('phase', v)),
    h('div', { class: 'row wrap' }, h('button', { class: 'btn small', onclick: () => { selLayers().forEach((x, i) => { x.mv = x.mv || defaultMovement(); x.mv.phase = +((i * 0.12) % 1).toFixed(2); x.behaviors.forEach((bb) => (bb.phase = +((i * 0.12) % 1).toFixed(2))); }); changed(); renderMovement(); toast('Offsets spread over the selected layers'); } }, 'Spread offsets over selected'))));
  // extra motions that Remix does with shaders / appendages
  const extra = h('div');
  const shown = l.behaviors.map((bh, i) => ({ bh, i })).filter(({ bh }) => bh.type !== 'blink' && bh.type !== 'talk');
  if (!shown.length) extra.append(h('p', { class: 'status' }, 'None. Hair sway, Breathe, Bounce and Jelly from Quick motions appear here.'));
  shown.forEach(({ bh, i }) => extra.append(behaviorCard(l, bh, i)));
  const add = h('select', null, h('option', { value: '' }, 'Add…'), ...BEHAVIORS.filter((d) => ['bend', 'breathe', 'bounce', 'wobble', 'look'].includes(d.type) && !(isBone(l) && d.type === 'bend')).map((d) => h('option', { value: d.type }, d.label)));
  add.onchange = () => { if (!add.value) return; for (const x of selLayers()) addB(x, defaultBehavior(add.value as BehaviorType)); changed(); renderAll(); };
  b.append(section('Wiggle & extras', 'Bend = hair or cloth bending from the anchor to the tip (Remix "Wiggle"). Breathe, Bounce, Jelly and Look are also here. Reverse flips the direction.', extra, add));
}
function behaviorCard(l: Layer, bh: Behavior, i: number) {
  const d = BEHAVIORS.find((x) => x.type === bh.type)!;
  const card = h('div', { class: 'maprow' });
  card.append(h('div', { class: 'row' }, h('strong', { class: 'grow' }, d.label),
    h('button', { class: 'mini' + (bh.amp < 0 ? ' on' : ''), title: 'Reverse direction', onclick: () => { bh.amp = -bh.amp; changed(); renderMovement(); } }, '⇄ Reverse'),
    h('button', { class: 'mini danger', onclick: () => { l.behaviors.splice(i, 1); changed(); renderAll(); } }, 'Remove')));
  const lo = Math.min(-d.amp[1], d.amp[0]);
  card.append(slider('Amount', lo, d.amp[1], d.amp[2], () => bh.amp, (v) => (bh.amp = v), d.unit));
  if (bh.type !== 'look') card.append(slider('Freq', 1, 12, 1, () => bh.cycles, (v) => (bh.cycles = v)), slider('Offset', 0, 1, 0.01, () => bh.phase, (v) => (bh.phase = v)));
  if (bh.type === 'bend') card.append(slider('Wave root → tip', 0, 1, 0.01, () => bh.lag ?? 0.35, (v) => (bh.lag = v)));
  if (bh.type === 'bounce') card.append(slider('Squash', 0, 1, 0.01, () => bh.squash ?? 0.5, (v) => (bh.squash = v)));
  return card;
}

// ----- Physics (Remix "Enable Physics" / rotational drag) -----
function renderPhysics() {
  const b = bodies.physics; b.replaceChildren();
  const l = sel();
  if (!project || !l) { b.append(h('p', { class: 'status' }, project ? 'Select a layer or bone first.' : 'Import an illustration first.')); return; }
  inspHead(l, b);
  if (project.remix) b.append(h('p', { class: 'status warn' }, 'Remix file: this tab is a preview only and is not saved into the .pngRemix. To change Remix\'s rotational drag, use "Rot. Drag" in Movement → Follow Through.'));
  b.append(copyBar());
  const ph = l.physics;
  const all = (f: (x: Layer) => void) => { for (const x of selLayers()) f(x); sim.reset(); };
  const presets: [string, Partial<NonNullable<Layer['physics']>>][] = [['Soft hair', { stiffness: 40, damping: 4, inertia: 1.6, gravity: 0.4, limit: 45 }], ['Bouncy', { stiffness: 90, damping: 3, inertia: 1.2, gravity: 0, limit: 35 }], ['Heavy', { stiffness: 25, damping: 8, inertia: 2.5, gravity: 1, limit: 60 }], ['Stiff', { stiffness: 160, damping: 12, inertia: 0.8, gravity: 0, limit: 20 }]];
  b.append(section('Physics', 'Swing that follows the parent: when the parent moves (Movement, Bounce, keyframes…), this layer swings around its anchor and settles, like hair, ears, a tail or earrings. The parent must move, or nothing happens. Drag (in Movement) is the other kind of weight: position lag instead of swing.',
    check('Enable Physics', () => !!ph?.on, (v) => all((x) => { if (v) x.physics = { ...(x.physics || defaultPhysics()), on: true }; else if (x.physics) x.physics.on = false; }), () => { renderPhysics(); renderLayers(); }),
    h('div', { class: 'chips' }, ...presets.map(([n, v]) => h('button', { class: 'chip', onclick: () => { all((x) => (x.physics = { ...(x.physics || defaultPhysics()), ...v, on: true })); changed(); renderPhysics(); renderLayers(); toast(`${n} → ${selection.size} layer${selection.size > 1 ? 's' : ''}`); } }, n)))));
  if (ph?.on) {
    b.append(section('Spring', 'Stiffness = how fast it returns, Damping = how quickly the swing dies, Inertia = how strongly it reacts, Gravity = pulls the tip down, Max swing = the angle limit.',
      slider('Stiffness', 1, 200, 1, () => ph.stiffness, (v) => all((x) => x.physics && (x.physics.stiffness = v))),
      slider('Damping', 0, 30, 0.5, () => ph.damping, (v) => all((x) => x.physics && (x.physics.damping = v))),
      slider('Inertia', -5, 5, 0.05, () => ph.inertia, (v) => all((x) => x.physics && (x.physics.inertia = v)), '', revBtn('Reverse the swing', () => { all((x) => x.physics && (x.physics.inertia = -x.physics.inertia)); changed(); renderPhysics(); })),
      slider('Gravity', 0, 5, 0.05, () => ph.gravity, (v) => all((x) => x.physics && (x.physics.gravity = v))),
      slider('Max swing', 5, 180, 1, () => ph.limit, (v) => all((x) => x.physics && (x.physics.limit = v)), '°')));
    const par = byId(l.parent);
    const moves = (x: Layer | null): boolean => { let q = x, g = 0; while (q && g++ < 40) { const m = q.mv; if ((m && (m.xAmp || m.yAmp || m.rotDeg || m.autoRot || m.scaleAmp || m.turnAmp || m.nodAmp)) || q.behaviors.some((bb) => bb.type === 'bounce' || bb.type === 'float' || bb.type === 'sway' || bb.type === 'move') || (q.keys && Object.values(q.keys).some((k) => k?.length))) return true; q = byId(q.parent); } return false; };
    if (!par) b.append(h('p', { class: 'status warn' }, 'This layer has no parent, so physics has nothing to follow. Give it a parent that moves.'));
    else if (!moves(par)) b.append(h('p', { class: 'status warn' }, `The parent "${par.name}" doesn't move yet. Give it a motion (Movement tab) or keyframes.`));
  }
}

// ----- Bones: a 3-step workflow with visible results -----
function boneMoves(bn: Layer) {
  const m = bn.mv;
  if (bn.keys && Object.values(bn.keys).some((k) => k?.length)) return 'keyframes';
  if (m && (m.rotDeg || m.autoRot)) return 'swing';
  if (bn.physics?.on) return 'physics';
  return '';
}
function renderBones() {
  const b = bodies.bind; b.replaceChildren();
  if (!project) { b.append(h('p', { class: 'status' }, 'Import an illustration first.')); return; }
  const p = project;
  const bones = p.layers.filter(isBone);
  const s = sel();
  // step 1
  b.append(section('1 · Draw bones', 'Tap "+ Draw bone", then drag on the picture from the joint (root) to the tip. For a chain (tail, braid, arm), keep the last bone selected and start the next one at its tip: it becomes its child. Tap "Done" when finished.',
    h('div', { class: 'row wrap' },
      h('button', { class: 'btn small' + (tool === 'bone-new' ? ' primary' : ''), onclick: () => { setSTool(sTool === 'create' ? 'rotate' : 'create'); renderBones(); renderTree(); if (sTool === 'create') toast('Drag from the joint to the tip'); } }, tool === 'bone-new' ? 'Done (Rotate tool)' : '+ Draw bone'),
      h('button', { class: 'btn small', disabled: !s || !isBone(s), onclick: () => select(null) }, 'Deselect (next = new chain)')),
    bones.length ? listBones(bones) : h('p', { class: 'status' }, 'No bones yet.')));
  if (!bones.length) return;
  // step 2: bind
  const imgs = p.layers.filter((l) => !l.isGroup && !isBone(l));
  if (s && isBone(s)) {
    // compact: only what this bone moves, plus one dropdown to add more
    const bound = imgs.filter((l) => l.skin?.includes(s.id) || l.parent === s.id);
    const list = h('div', { class: 'bound-list' });
    for (const l of bound) {
      const rigid = l.parent === s.id;
      list.append(h('div', { class: 'bound-row' }, h('span', { class: 'bk', title: rigid ? 'Attached rigidly' : 'Mesh: bends with the bone' }, rigid ? '📌' : '〰'), h('span', { class: 't' }, l.name),
        h('button', { class: 'mini', title: 'Select this layer', onclick: () => select(l.id) }, 'Select'),
        h('button', { class: 'mini danger', title: 'Unbind', 'aria-label': `Unbind ${l.name}`, onclick: () => {
          if (rigid) l.parent = null; else { l.skin = l.skin!.filter((x) => x !== s.id); if (!l.skin.length) l.skin = undefined; }
          changed(); renderAll();
        } }, '✕')));
    }
    if (!bound.length) list.append(h('p', { class: 'status' }, 'No layer bound yet.'));
    const free = imgs.filter((l) => !bound.includes(l)).sort((x, y) => x.name.localeCompare(y.name, undefined, { numeric: true }));
    const add = h('select', { class: 'bind-add' }, h('option', { value: '' }, `+ Bind a layer (${free.length})…`), ...free.map((l) => h('option', { value: l.id }, l.name + (l.skin?.length ? '  (already on other bones)' : ''))));
    add.onchange = () => { const l = byId(add.value); if (l) { bindTo(l, [s.id]); changed(); renderAll(); toast(`${l.name} bound to ${s.name}`); } };
    b.append(section(`2 · Layers moved by "${s.name}"`, 'Bound layers bend with the bone (〰). Bind the same layer to every bone of a chain and it bends smoothly between them. Use the dropdown to add a layer, ✕ to unbind. Auto-bind picks the layers that lie under the bones.', list,
      h('div', { class: 'row wrap' }, add, h('button', { class: 'btn small', onclick: () => autoBind() }, 'Auto-bind'))));
  } else {
    b.append(section('2 · Bind layers', 'Select a bone (tap it on the picture or in the list above) to choose which layers it moves. Or select image layers in the list on the left and press Auto-bind: each gets bound to the bones that lie over it.',
      h('div', { class: 'row wrap' }, h('button', { class: 'btn small', onclick: () => autoBind() }, 'Auto-bind selected layers'))));
  }
  // step 3: make them move
  const chainOf = (bn: Layer): Layer[] => { const out = [bn]; let kids = bones.filter((x) => x.parent === bn.id); let g = 0; while (kids.length && g++ < 30) { out.push(kids[0]); kids = bones.filter((x) => x.parent === kids[0].id); } return out; };
  const target = s && isBone(s) ? s : null;
  b.append(section('3 · Make the bones move', 'Bound layers only change when their bones move. Either animate them yourself: switch to ANIMATE, move the playhead in the dopesheet and rotate / move the bones (every change is keyed), or let Rig Desk move them with one tap below.',
    target ? h('div', { class: 'preset-grid' },
      h('button', { class: 'preset', onclick: () => { for (const [i, x] of chainOf(target).entries()) { x.mv = x.mv || defaultMovement(); x.mv.rotDeg = 8; x.mv.rotFreq = 1; x.mv.phase = +(i * 0.1).toFixed(2); } sim.reset(); changed(); renderAll(); toast('Wave on the chain'); } }, 'Wave (chain)'),
      h('button', { class: 'preset', onclick: () => { target.mv = target.mv || defaultMovement(); target.mv.rotDeg = 10; target.mv.rotFreq = 1; sim.reset(); changed(); renderAll(); } }, 'Swing this bone'),
      h('button', { class: 'preset', onclick: () => { const ch = chainOf(target); ch[0].mv = ch[0].mv || defaultMovement(); if (!ch[0].mv.rotDeg) { ch[0].mv.rotDeg = 8; ch[0].mv.rotFreq = 1; } for (const x of ch.slice(1)) x.physics = { ...defaultPhysics(), on: true }; sim.reset(); changed(); renderAll(); toast('First bone swings, the rest follow with physics'); } }, 'Swing + physics'),
      h('button', { class: 'preset danger', onclick: () => { for (const x of chainOf(target)) { x.mv = defaultMovement(); if (x.physics) x.physics.on = false; } sim.reset(); changed(); renderAll(); } }, 'Stop')) : h('p', { class: 'status' }, 'Select a bone first.'),
    h('div', { class: 'row wrap' }, h('button', { class: 'btn small' + (phase === 'animate' ? ' primary' : ''), onclick: () => { setPhase(phase === 'animate' ? 'setup' : 'animate'); renderBones(); } }, phase === 'animate' ? 'In ANIMATE mode: pose the bones' : 'Switch to ANIMATE to key bones'))));
  if (target) b.append(h('div', { class: 'row wrap' }, h('button', { class: 'btn small', onclick: () => showTab('bone') }, 'Joint, angle, parent → Transform tab')));
}
function listBones(bones: Layer[]) {
  const box = h('div', { class: 'layer-list' });
  const rows: Layer[] = [];
  const walk = (list: Layer[], g = 0) => { for (const x of list) { if (rows.includes(x)) continue; rows.push(x); if (g < 30) walk(bones.filter((y) => y.parent === x.id), g + 1); } };
  walk(bones.filter((y) => !y.parent || !isBone(byId(y.parent) || ({} as Layer))));
  for (const x of rows) {
    const att = project!.layers.filter((l) => (l.parent === x.id && !isBone(l)) || l.skin?.includes(x.id)).length;
    const mv = boneMoves(x);
    const row = h('div', { class: 'list-item layer-row bone-row' + (selected === x.id ? ' on' : ''), 'data-id': x.id, style: `padding-left:${6 + depthOf(x) * 14}px`, onclick: () => { select(x.id); tool = 'bone'; renderTools(); } },
      h('span', { class: 't' }, '🦴 ' + x.name), h('small', { class: 'tag' + (mv ? '' : ' dim') }, [att ? `${att} bound` : 'nothing bound', mv || 'still'].join(' · ')));

    box.append(row);
  }
  return box;
}
/** a bound layer keeps its place in the tree; the skeleton is hung on the layer's parent so it still follows (e.g. a tail on a bouncing body) */
function bindTo(l: Layer, boneIds: string[]) {
  const old = l.parent ? byId(l.parent) : null;
  if (old && !isBone(old)) for (const id of boneIds) {
    let r = byId(id), g = 0;
    while (r && r.parent && isBone(byId(r.parent) || ({} as Layer)) && g++ < 40) r = byId(r.parent);
    if (r && !r.parent) {
      // the old parent bends with bones itself: hang on its nearest bone, so the skeleton follows the bend
      if (old.skin?.length) {
        const cand = old.skin.map((id) => byId(id)).filter((x): x is Layer => !!x && x.id !== r!.id && !descendants(r!.id).has(x.id));
        let best: Layer | null = null, bd = Infinity;
        for (const c of cand) { const t2 = boneTail(c); const d = segDist(r.pivot, c.pivot, t2); if (d < bd) { bd = d; best = c; } }
        r.parent = best ? best.id : old.id;
      } else r.parent = old.id;
    }
  }
  l.skin = [...new Set([...(l.skin || []), ...boneIds])];
  if (old && isBone(old)) l.parent = null;
}
function autoBind() {
  const p = project!;
  const bones = p.layers.filter(isBone);
  const s = sel();
  const targets = s && isBone(s) ? p.layers.filter((l) => !l.isGroup && !isBone(l)) : selLayers().filter((l) => !l.isGroup && !isBone(l));
  let n = 0;
  for (const l of targets) {
    const hit = bones.filter((bn) => { const t2 = boneTail(bn); const inside = (q: { x: number; y: number }) => q.x >= l.x && q.x <= l.x + l.w && q.y >= l.y && q.y <= l.y + l.h; return inside(bn.pivot) || inside(t2) || inside({ x: (bn.pivot.x + t2.x) / 2, y: (bn.pivot.y + t2.y) / 2 }); });
    if (!hit.length) continue;
    l.skin = undefined; bindTo(l, hit.map((x) => x.id)); n++;
  }
  if (!n) { toast(targets.length ? 'No bone lies over those layers. Draw the bones over the part first.' : 'Select image layers in the list first', true); return; }
  changed(); renderAll();
  const still = bones.filter((bn) => !boneMoves(bn)).length;
  toast(`Bound ${n} layer${n > 1 ? 's' : ''}.${still ? ' Now give the bones a motion in step 3 so they move.' : ''}`);
}

function remixSection(p: Project) {
  const toggles = p.layers.filter((l) => l.toggle !== undefined);
  const tlist = h('div', { class: 'bound-list' });
  for (const l of toggles) tlist.append(h('label', { class: 'bound-row' }, h('input', { type: 'checkbox', checked: !!l.toggle, onchange: (e: any) => { l.toggle = e.target.checked; changed(); renderLayers(); } }), h('span', { class: 't' }, l.name), h('button', { class: 'mini', onclick: (e: Event) => { e.preventDefault(); select(l.id); showTab('properties'); } }, 'Select')));
  return section('PNGTuber Remix model', `Opened from ${p.remix!.file} (Remix ${(p as any).remixVersion || '?'}). You edit state 1: parents, order, Z Order, position, anchor (Offset), rotation, size, visibility, clip, blink and talk, toggles, and Movement (Remix units: Freq = speed like in Remix). Save as .pngRemix writes a new file from your original: everything Rig Desk doesn't show (other states, hotkeys, meshes, wiggle settings, follow-mouse ranges, throwables, model settings) stays exactly as it was. The preview is close to Remix but not identical: Remix reacts to your voice and mouse.${remixNotes.length ? ` Shown but not editable here: ${remixNotes.join(', ')}.` : ''}`,
    h('div', { class: 'row wrap' },
      h('button', { class: 'btn primary', onclick: () => saveRemix(false) }, 'Save as .pngRemix'),
      h('button', { class: 'btn', onclick: () => saveRemix(true) }, 'Share .pngRemix')),
    check('Preview talking (mouth open)', () => !!p.talking, (v) => (p.talking = v)),
    toggles.length ? h('h3', null, `Toggles (${toggles.length})`) : null,
    toggles.length ? h('p', { class: 'status' }, 'Ticked = on when the model opens in Remix (the hotkeys stay as they are).') : null,
    toggles.length ? tlist : null);
}

// ----- Model: template, loop, blinking, looking, project file -----
function renderModel() {
  const b = bodies.model; b.replaceChildren();
  if (!project) { b.append(h('p', { class: 'status' }, 'Import an illustration first.')); return; }
  const p = project;
  if (p.remix) b.append(remixSection(p));
  const grid = h('div', { class: 'tpl-grid' });
  if (!p.remix) for (const tp of TEMPLATES) grid.append(h('button', { class: 'tpl' + (p.template === tp.id ? ' on' : ''), onclick: () => { useTemplate(p, tp.id); sim.reset(); changed(); renderAll(); toast(`Template: ${tp.label}`); } }, h('strong', null, tp.label), h('small', null, tp.help)));
  if (!p.remix) b.append(section('Start from a template', 'A template reads your layer names and gives each part a motion. It replaces the current motions; fine-tune afterwards in Movement.', grid, h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'btn small', onclick: showNaming }, 'Layer naming guide'))));
  b.append(section('Loop', 'Every motion repeats a whole number of times inside the loop, so the exported GIF loops without a jump. Emotes: 1–2 s. Illustrations: 3–6 s.',
    slider('Loop length', 0.5, 10, 0.1, () => p.loop, (v) => { p.loop = v; t = t % v; }, 's'),
    slider('Blinks per loop', 0, 4, 1, () => p.blinks.length, (v) => { p.blinks = Array.from({ length: v }, (_, i) => (0.6 + i * (1 / Math.max(1, v)) + (i % 2) * 0.07) % 1); })));
  const look = h('div', { class: 'chips' });
  for (const [id, label] of [['none', 'Still'], ['wander', 'Look around'], ['pointer', 'Follow my finger']] as const) look.append(h('button', { class: 'chip' + (p.lookMode === id ? ' on' : ''), onclick: () => { p.lookMode = id; changed(); renderModel(); } }, label));
  b.append(section('Looking', 'Layers with Depth (Properties) move when the character looks around: front parts more, back hair the other way, for a soft 3D head turn.', look, slider('Look distance', 0, 5, 0.1, () => p.lookAmount, (v) => (p.lookAmount = v), '%')));
  const name = h('input', { type: 'text', value: p.name, oninput: () => { p.name = name.value; nameLbl.textContent = p.name; changed(); } });
  b.append(section('Project', 'Projects save themselves on this device. Download a .rigdesk file to keep a copy or to open it on another device.',
    h('label', { class: 'field' }, 'Name', name),
    h('div', { class: 'status' }, `${p.width} × ${p.height} px · ${p.layers.filter((l) => !l.isGroup && !isBone(l)).length} layers`),
    h('div', { class: 'row wrap' },
      h('button', { class: 'btn primary', onclick: async () => download(await projectZip(), `${safeName(p.name)}.rigdesk.zip`) }, 'Download project'),
      h('button', { class: 'btn', onclick: async () => share(await projectZip(), `${safeName(p.name)}.rigdesk.zip`) }, 'Share'),
      h('button', { class: 'btn', onclick: pickImport }, 'Import another'),
      h('button', { class: 'btn danger', onclick: async () => { try { await dbDo('readwrite', (s) => s.delete(projectId)); } catch { /* */ } project = null; selection.clear(); selected = null; renderer.clear(); renderAll(); nameLbl.textContent = 'No illustration open'; showStart(); } }, 'Close & remove from device'))));
}

// ---------- Spine mode: Setup / Animate, Rotate / Translate / Scale / Create tools, tree, dopesheet ----------
type Ch = 'rot' | 'tr' | 'sc' | 'op';
const CH: Record<Ch, { label: string; props: Prop[] }> = { rot: { label: 'Rotate', props: ['rot'] }, tr: { label: 'Translate', props: ['x', 'y'] }, sc: { label: 'Scale', props: ['sx', 'sy'] }, op: { label: 'Opacity', props: ['op'] } };
const FPS = 30;
const isSetup = () => editor === 'spine' && phase === 'setup';
function setBase(l: Layer, prop: Prop, v: number) {
  if (prop === 'op') { l.opacity = v; return; }
  l.base = l.base || { x: 0, y: 0, rot: 0, sx: 1, sy: 1 };
  (l.base as any)[prop] = v;
}
function baseOf(l: Layer, prop: Prop): number {
  if (prop === 'op') return l.opacity;
  const b = l.base as any;
  return b ? b[prop] ?? (prop === 'sx' || prop === 'sy' ? 1 : 0) : prop === 'sx' || prop === 'sy' ? 1 : 0;
}
/** Spine: Setup edits the rest pose, Animate keys at the playhead (auto key) */
function spineSet(l: Layer, prop: Prop, v: number) {
  if (isSetup()) setBase(l, prop, v);
  else { const tt = snapT(t); keyAbs(l, prop, tt, v); selKeyG = { l: l.id, props: [prop], t: tt }; }
}
const snapT = (x: number) => +(Math.round(x * FPS) / FPS).toFixed(4);
function setPhase(ph: 'setup' | 'animate') {
  phase = ph;
  recording = ph === 'animate';
  tlRec.classList.toggle('on', recording);
  document.body.classList.toggle('spine-setup', editor === 'spine' && ph === 'setup');
  if (ph === 'setup') { playing = false; tlPlay.textContent = 'Play'; }
  sim.reset();
  renderTools(); render.bone(); render.layers();
}
function setSTool(tl: typeof sTool) {
  sTool = tl;
  tool = tl === 'create' ? 'bone-new' : 'bone';
  renderTools();
}
function switchEditor(m: 'remix' | 'spine') {
  editor = m;
  if (project) (project as any).editor = m;
  document.body.classList.toggle('mode-spine', m === 'spine');
  modeSeg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', (b as HTMLElement).dataset.m === m));
  buildTabs();
  if (m === 'spine') { setSTool(sTool); setPhase(phase); } else { tool = 'layer'; recording = false; tlRec.classList.remove('on'); document.body.classList.remove('spine-setup'); }
  timeline.querySelector('.tl-bar')!.classList.toggle('spine', m === 'spine');
  showTab(m === 'spine' ? 'bone' : 'properties');
  renderAll();
  if (project) autosave();
}

// ----- tree (left panel in Spine mode) -----
function ownerBone(l: Layer): Layer | null {
  if (l.skin?.length) return byId(l.skin[0]);
  const par = byId(l.parent);
  return par && isBone(par) ? par : null;
}
function renderTree() {
  const b = bodies.layers; b.replaceChildren();
  b.append(h('h2', null, 'Tree'), h('p', { class: 'note' }, 'Like the Spine tree: the skeleton\'s bones in their hierarchy, with the images each bone moves listed under it (〰 bends with the bone, 📌 attached rigidly). Images not on any bone are listed at the bottom. Draw order (who is in front) still comes from the layer list in Remix mode and Z Order.'));
  if (!project) { b.append(h('p', { class: 'status' }, 'Import an illustration first.')); return; }
  const p = project;
  const l0 = sel();
  b.append(h('div', { class: 'tool-row' },
    iconBtn('+ Bone', 'Create tool: drag from the joint to the tip', () => setSTool('create'), { cls: sTool === 'create' ? 'on' : '' }),
    iconBtn('Rename', 'Rename (Enter saves)', () => l0 && rename(l0), { disabled: !l0 }),
    iconBtn('Set parent', 'Then tap the new parent bone', () => (pickParentFor ? endPickParent() : startPickParent()), { disabled: !l0, cls: pickParentFor ? 'on' : '' }),
    iconBtn('Delete', 'Delete the selected bone or image', deleteSelected, { disabled: !l0, cls: 'danger' })), pickBanner);
  const bones = p.layers.filter(isBone);
  const imgs = p.layers.filter((l) => !l.isGroup && !isBone(l));
  const list = h('div', { class: 'layer-list tree' + (pickParentFor ? ' picking' : '') });
  const row = (l: Layer, depth: number, label: Node | string, tag: string, extra = '') => {
    const kids = isBone(l) && (bones.some((x) => x.parent === l.id) || imgs.some((x) => ownerBone(x) === l));
    const tw = kids ? h('button', { class: 'twisty', 'aria-label': l.collapsed ? 'Open' : 'Close' }, l.collapsed ? '▸' : '▾') : h('span', { class: 'twisty-sp' });
    tw.addEventListener('click', (e) => { e.stopPropagation(); l.collapsed = !l.collapsed; autosave(); renderTree(); });
    const name = h('span', { class: 't' }, label);
    const r = h('div', { class: 'list-item layer-row' + extra + (selection.has(l.id) ? (selected === l.id ? ' on' : ' on2') : ''), 'data-id': l.id, style: `padding-left:${4 + depth * 14}px` }, tw, name, tag ? h('small', { class: 'tag' }, tag) : null);
    r.onclick = (e) => {
      if (tryPickParent(l)) return;
      const now = performance.now(), dbl = lastRowTap.id === l.id && now - lastRowTap.t < 450;
      lastRowTap = { id: l.id, t: now };
      if (dbl) { lastRowTap = { id: '', t: 0 }; rename(l); return; }
      select(l.id, e.shiftKey || e.ctrlKey || e.metaKey);
    };
    list.append(r);
  };
  list.append(h('div', { class: 'tree-head' }, '🦴 Skeleton'));
  const walk = (parent: string | null, depth: number) => {
    const level = bones.filter((x) => (parent ? x.parent === parent : !x.parent || !isBone(byId(x.parent) || ({} as Layer))));
    for (const bn of level) {
      const mv = boneMoves(bn);
      const keys = bn.keys && Object.values(bn.keys).some((k) => k?.length);
      row(bn, depth, `🦴 ${bn.name}`, [mv && mv !== 'keyframes' ? mv : '', keys ? '◆' : ''].filter(Boolean).join(' · '), ' bone-row');
      if (bn.collapsed) continue;
      for (const im of imgs.filter((x) => ownerBone(x) === bn)) row(im, depth + 1, `${im.parent === bn.id ? '📌' : '〰'} ${im.name}`, im.skin && im.skin.length > 1 ? `+${im.skin.length - 1} bones` : '', ' att-row');
      walk(bn.id, depth + 1);
    }
  };
  if (!bones.length) list.append(h('p', { class: 'status' }, 'No bones yet. Tap "+ Bone" (or press C) and drag on the picture.'));
  else walk(null, 0);
  const free = imgs.filter((x) => !ownerBone(x));
  if (free.length) {
    list.append(h('div', { class: 'tree-head' }, `🖼 Images not on bones (${free.length})`));
    for (const im of free) row(im, 0, im.name, im.keys && Object.values(im.keys).some((k) => k?.length) ? '◆' : '');
  }
  b.append(list);
}

// ----- Transform tab -----
function renderBoneTab() {
  const b = bodies.bone; b.replaceChildren();
  (render as any).motionValues = () => {};
  const l = sel();
  if (!project || !l) { b.append(h('p', { class: 'status' }, project ? 'Select a bone or image (tap it on the picture or in the tree).' : 'Import an illustration first.')); return; }
  inspHead(l, b);
  const bone = isBone(l);
  if (isSetup()) {
    if (bone) {
      b.append(section('Setup pose', 'The rest pose of the skeleton. Changing a bone here (or with the tools on the stage) moves its whole chain. Animations are added on top in Animate mode.',
        h('div', { class: 'grid2' },
          numField('Rotation (°)', () => ((l.angle || 0) * 180) / Math.PI, (v) => editBoneSetup(l, () => (l.angle = (v * Math.PI) / 180)), 0.5),
          numField('Length', () => l.len || 60, (v) => editBoneSetup(l, () => (l.len = Math.max(4, v)))),
          numField('X', () => l.pivot.x, (v) => editBoneSetup(l, () => setJoint(l, v, l.pivot.y))),
          numField('Y', () => l.pivot.y, (v) => editBoneSetup(l, () => setJoint(l, l.pivot.x, v))))));
    } else {
      b.append(section('Setup pose', 'Where this image rests. In Animate mode, its keys are added on top.',
        h('div', { class: 'grid2' },
          numField('X', () => baseOf(l, 'x'), (v) => setBase(l, 'x', v)), numField('Y', () => baseOf(l, 'y'), (v) => setBase(l, 'y', v)),
          numField('Rotation (°)', () => baseOf(l, 'rot'), (v) => setBase(l, 'rot', v), 0.5), numField('Opacity', () => l.opacity, (v) => setBase(l, 'op', Math.max(0, Math.min(1, v))), 0.05),
          numField('Scale X', () => baseOf(l, 'sx'), (v) => setBase(l, 'sx', v), 0.01), numField('Scale Y', () => baseOf(l, 'sy'), (v) => setBase(l, 'sy', v), 0.01))));
    }
  } else {
    // animate: values at the playhead + a key button per channel, like Spine
    const inputs: { prop: Prop; el: HTMLInputElement }[] = [];
    const tt = () => snapT(t);
    const keyAt = (prop: Prop) => !!l.keys?.[prop]?.some((k) => Math.abs(k.t - tt()) < 1e-3);
    const chRow = (ch: Ch) => {
      const props = CH[ch].props;
      const has = props.every(keyAt), any = props.some((pr) => l.keys?.[pr]?.length);
      const kb = h('button', { class: 'keybtn' + (has ? ' on' : any ? ' some' : ''), title: has ? 'Remove the key at the playhead' : 'Key this channel at the playhead', 'aria-label': `Key ${CH[ch].label}` }, has ? '◆' : '◇');
      kb.onclick = () => {
        for (const pr of props) {
          if (has) { const arr = l.keys![pr]!; const i = arr.findIndex((k) => Math.abs(k.t - tt()) < 1e-3); if (i >= 0) arr.splice(i, 1); }
          else keyAbs(l, pr, tt(), propNow(l, pr));
        }
        changed(); renderBoneTab(); renderTree();
      };
      const fields = props.map((pr) => {
        const el = h('input', { type: 'number', step: pr === 'sx' || pr === 'sy' || pr === 'op' ? 0.01 : pr === 'rot' ? 0.5 : 1, value: +propNow(l, pr).toFixed(2) });
        el.oninput = () => { if (el.value === '' || isNaN(+el.value)) return; spineSet(l, pr, +el.value); changed(); };
        el.addEventListener('keydown', (e) => { if (e.key === 'Enter') { el.blur(); renderBoneTab(); renderTree(); } });
        inputs.push({ prop: pr, el });
        return el;
      });
      return h('div', { class: 'ch-row' }, h('span', { class: 'slabel' }, CH[ch].label), h('div', { class: 'ch-fields' }, ...fields), kb);
    };
    (render as any).motionValues = () => { for (const { prop, el } of inputs) if (document.activeElement !== el) el.value = String(+propNow(l, prop).toFixed(2)); };
    b.append(section(`Pose at frame ${Math.round(t * FPS)}`, 'Animate mode keys automatically: rotating, moving or scaling on the stage (or typing a value) sets a key at the playhead. ◇ = no key here, ◆ = key here (tap to remove), half-lit = the channel has keys elsewhere. Translate and Scale are X and Y.',
      chRow('rot'), chRow('tr'), chRow('sc'), bone ? null : chRow('op'),
      h('div', { class: 'row wrap' },
        h('button', { class: 'btn small', onclick: () => { for (const ch of (bone ? ['rot', 'tr', 'sc'] : ['rot', 'tr', 'sc', 'op']) as Ch[]) for (const pr of CH[ch].props) keyAbs(l, pr, tt(), propNow(l, pr)); changed(); renderBoneTab(); renderTree(); } }, '◆ Key all channels'),
        h('button', { class: 'btn small', onclick: () => { for (const ch of ['rot', 'tr', 'sc'] as Ch[]) for (const pr of CH[ch].props) setKey(l, pr, tt(), pr === 'sx' || pr === 'sy' ? 1 : 0); changed(); renderBoneTab(); } }, 'Key setup pose here'))));
  }
  if (bone) {
    const par = byId(l.parent);
    b.append(section('Hierarchy', null, h('label', { class: 'field' }, 'Parent', parentSelect(l)),
      par && isBone(par) ? (isConnected(l, par) ? h('p', { class: 'status' }, `✓ Joint connected to the tip of "${par.name}"`)
        : h('div', { class: 'row wrap' }, h('span', { class: 'status grow' }, `Child of "${par.name}", joint not on its tip (dashed line)`), h('button', { class: 'btn small', onclick: () => { connectToParent(l); sim.reset(); changed(); renderAll(); } }, 'Connect to parent tip'))) : null));
  } else {
    const ob = ownerBone(l);
    b.append(section('Bone', null, h('p', { class: 'status' }, ob ? `${l.parent === ob.id ? 'Attached to' : 'Bends with'} "${ob.name}"${l.skin && l.skin.length > 1 ? ` and ${l.skin.length - 1} more` : ''}.` : 'Not on a bone yet. Select a bone and bind this image in the Rig tab.')));
  }
}

// ----- dopesheet (timeline in Spine mode) -----
type DRow = { kind: 'sum' } | { kind: 'item'; l: Layer } | { kind: 'ch'; l: Layer; ch: Ch };
let selKeyG: { l: string | null; props: Prop[]; t: number } | null = null; // l null = summary (all layers)
let dsScroll = 0;
const DS = { label: 118, ruler: 18, row: 20 };
function dsRows(): DRow[] {
  const p = project!;
  const rows: DRow[] = [{ kind: 'sum' }];
  const order: Layer[] = [];
  const bones = p.layers.filter(isBone);
  const walk = (parent: string | null) => { for (const bn of bones.filter((x) => (parent ? x.parent === parent : !x.parent || !isBone(byId(x.parent) || ({} as Layer))))) { order.push(bn); walk(bn.id); } };
  walk(null);
  for (const l of p.layers) if (!isBone(l) && !l.isGroup && ((l.keys && Object.values(l.keys).some((k) => k?.length)) || l.id === selected)) order.push(l);
  for (const l of order) {
    rows.push({ kind: 'item', l });
    if (l.id === selected) for (const ch of (isBone(l) ? ['rot', 'tr', 'sc'] : ['rot', 'tr', 'sc', 'op']) as Ch[]) rows.push({ kind: 'ch', l, ch });
  }
  return rows;
}
function rowProps(r: DRow): { l: Layer; props: Prop[] }[] {
  if (r.kind === 'sum') return project!.layers.filter((l) => l.keys).map((l) => ({ l, props: PROPS.map((x) => x.id) }));
  if (r.kind === 'item') return [{ l: r.l, props: PROPS.map((x) => x.id) }];
  return [{ l: r.l, props: CH[r.ch].props }];
}
function rowTimes(r: DRow): number[] {
  const s = new Set<number>();
  for (const { l, props } of rowProps(r)) for (const pr of props) for (const k of l.keys?.[pr] || []) s.add(+k.t.toFixed(4));
  return [...s].sort((a, b) => a - b);
}
function dsX(tt: number) { return DS.label + (tt / project!.loop) * (tlCanvas.clientWidth - DS.label - 12); }
function dsT(x: number) { return Math.max(0, Math.min(project!.loop, ((x - DS.label) / (tlCanvas.clientWidth - DS.label - 12)) * project!.loop)); }
function drawDopesheet() {
  const c = tlCanvas, ctx = c.getContext('2d')!;
  const dpr = c.width / Math.max(1, c.clientWidth);
  ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, c.width, c.height); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (!project) return;
  const W = c.clientWidth, H = c.clientHeight, p = project;
  const frames = Math.round(p.loop * FPS);
  tlTime.textContent = `frame ${Math.round(t * FPS)} / ${frames}`;
  ctx.font = '11px system-ui'; ctx.textBaseline = 'middle';
  const rows = dsRows();
  dsScroll = Math.max(0, Math.min(dsScroll, Math.max(0, rows.length * DS.row - (H - DS.ruler))));
  ctx.save(); ctx.beginPath(); ctx.rect(0, DS.ruler, W, H - DS.ruler); ctx.clip();
  rows.forEach((r, i) => {
    const y = DS.ruler + i * DS.row - dsScroll;
    if (y + DS.row < DS.ruler || y > H) return;
    const isSel = r.kind !== 'sum' && r.l.id === selected && r.kind === 'item';
    ctx.fillStyle = isSel ? '#3a3413' : r.kind === 'ch' ? '#191b1f' : i % 2 ? '#22252b' : '#1e2025'; ctx.fillRect(0, y, W, DS.row);
    ctx.textAlign = 'left';
    const label = r.kind === 'sum' ? 'Summary' : r.kind === 'item' ? (isBone(r.l) ? '🦴 ' : '🖼 ') + r.l.name : '   ' + CH[r.ch].label;
    ctx.fillStyle = r.kind === 'ch' ? '#9a9ca3' : '#ece9e1';
    ctx.fillText(label.length > 18 ? label.slice(0, 17) + '…' : label, 6, y + DS.row / 2);
    const times = rowTimes(r);
    const col = r.kind === 'sum' ? '#cfcfcf' : r.kind === 'item' ? '#9ad0ff' : r.ch === 'rot' ? '#5fd38d' : r.ch === 'tr' ? '#6aa9ff' : r.ch === 'sc' ? '#ff6b5e' : '#c99cff';
    for (const tk of times) {
      const x = dsX(tk), cy = y + DS.row / 2;
      const on = selKeyG && Math.abs(selKeyG.t - tk) < 1e-3 && ((r.kind === 'sum' && selKeyG.l === null) || (r.kind !== 'sum' && selKeyG.l === r.l.id && sameProps(selKeyG.props, rowProps(r)[0].props)));
      ctx.fillStyle = on ? '#f4d23c' : col;
      ctx.beginPath(); ctx.moveTo(x, cy - 5); ctx.lineTo(x + 5, cy); ctx.lineTo(x, cy + 5); ctx.lineTo(x - 5, cy); ctx.closePath(); ctx.fill();
    }
  });
  ctx.restore();
  // ruler in frames
  ctx.fillStyle = '#15171a'; ctx.fillRect(0, 0, W, DS.ruler);
  ctx.fillStyle = '#9a9ca3'; ctx.textAlign = 'left';
  const pxPerF = (W - DS.label - 12) / Math.max(1, frames);
  const stepF = pxPerF > 14 ? 1 : pxPerF > 6 ? 5 : pxPerF > 2 ? 10 : 30;
  for (let f = 0; f <= frames; f += stepF) { const x = dsX(f / FPS); const major = f % (stepF * 2) === 0 || stepF >= 10; ctx.fillRect(x, major ? 0 : 8, 1, major ? 8 : 4); if (major) ctx.fillText(String(f), x + 2, 11); }
  const px = dsX(t);
  ctx.fillStyle = isSetup() ? '#6b6e75' : '#ff6b5e'; ctx.fillRect(px - 0.75, 0, 1.5, H);
  if (isSetup()) { ctx.fillStyle = 'rgba(16,17,20,.72)'; ctx.fillRect(DS.label, DS.ruler, W - DS.label, H - DS.ruler); ctx.fillStyle = '#ece9e1'; ctx.textAlign = 'center'; ctx.fillText('SETUP mode: the stage shows the rest pose. Switch to ANIMATE to add and edit keys.', (W + DS.label) / 2, DS.ruler + (H - DS.ruler) / 2); }
}
const sameProps = (a: Prop[], b: Prop[]) => a.length === b.length && a.every((x) => b.includes(x));
let dsDrag: { mode: 'scrub' | 'key'; row?: DRow; t0?: number; cur?: number } | null = null;
function groupKeys(r: DRow, tt: number): Key[] {
  const out: Key[] = [];
  for (const { l, props } of rowProps(r)) for (const pr of props) for (const k of l.keys?.[pr] || []) if (Math.abs(k.t - tt) < 1e-3) out.push(k);
  return out;
}
function dsDown(e: PointerEvent) {
  if (!project) return;
  const r = tlCanvas.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
  if (y < DS.ruler) { if (!isSetup()) { t = dsT(x); playing = false; tlPlay.textContent = 'Play'; dsDrag = { mode: 'scrub' }; } return; }
  const rows = dsRows();
  const row = rows[Math.floor((y - DS.ruler + dsScroll) / DS.row)];
  if (!row) return;
  if (x < DS.label) { if (row.kind !== 'sum') { select(row.l.id); showTab('bone'); } return; }
  if (isSetup()) return;
  const tk = rowTimes(row).find((tt) => Math.abs(dsX(tt) - x) < 8);
  if (tk !== undefined) {
    selKeyG = row.kind === 'sum' ? { l: null, props: PROPS.map((q) => q.id), t: tk } : { l: row.l.id, props: rowProps(row)[0].props, t: tk };
    const k0 = groupKeys(row, tk)[0]; if (k0) tlEase.value = k0.ease;
    t = tk; playing = false; tlPlay.textContent = 'Play';
    dsDrag = { mode: 'key', row, t0: tk, cur: tk };
    return;
  }
  t = dsT(x); playing = false; tlPlay.textContent = 'Play'; dsDrag = { mode: 'scrub' };
}
function dsMove(e: PointerEvent) {
  if (!dsDrag || !project) return;
  const r = tlCanvas.getBoundingClientRect(), x = e.clientX - r.left;
  if (dsDrag.mode === 'scrub') { t = dsT(x); return; }
  const nt = Math.min(snapT(dsT(x)), snapT(project.loop - 1 / FPS));
  if (dsDrag.row && dsDrag.cur !== undefined && Math.abs(nt - dsDrag.cur) > 1e-4) {
    // retime every key of the group; skip if any channel already has a key at the target frame
    const ks = groupKeys(dsDrag.row, dsDrag.cur);
    const clash = rowProps(dsDrag.row).some(({ l, props }) => props.some((pr) => (l.keys?.[pr] || []).some((k) => !ks.includes(k) && Math.abs(k.t - nt) < 1e-3)));
    if (clash) return;
    for (const k of ks) k.t = nt;
    for (const { l } of rowProps(dsDrag.row)) for (const pr of PROPS) l.keys?.[pr.id]?.sort((a, b) => a.t - b.t);
    dsDrag.cur = nt; if (selKeyG) selKeyG.t = nt; t = nt;
  }
}
function dsDeleteKey() {
  if (!selKeyG || !project) { toast('Tap a key diamond first'); return; }
  const g = selKeyG;
  const targets = g.l === null ? project.layers : [byId(g.l)!].filter(Boolean);
  for (const l of targets) for (const pr of g.props) { const arr = l.keys?.[pr]; if (!arr) continue; const i = arr.findIndex((k) => Math.abs(k.t - g.t) < 1e-3); if (i >= 0) arr.splice(i, 1); }
  selKeyG = null; changed(); renderAll();
}
function dsSetEase(v: Key['ease']) {
  if (!selKeyG || !project) return;
  const g = selKeyG;
  const targets = g.l === null ? project.layers : [byId(g.l)!].filter(Boolean);
  for (const l of targets) for (const pr of g.props) for (const k of l.keys?.[pr] || []) if (Math.abs(k.t - g.t) < 1e-3) k.ease = v;
  changed();
}

// ----- stage tools -----
function spineDown(e: PointerEvent, p: { x: number; y: number }) {
  const hitB = pickBone(p);
  let hit: Layer | null = hitB;
  if (!hit) { const im = pickLayer(p); if (im) hit = im.skin?.length ? byId(im.skin[0]) : im; }
  let l = sel();
  let fromEmpty = false;
  if (hit) { if (hit.id !== selected) select(hit.id); l = hit; }
  else fromEmpty = true;
  if (!l || l.isGroup) { setPointer(p); return; }
  const kind = sTool === 'translate' ? 's-tr' : sTool === 'scale' ? 's-sc' : 's-rot';
  act = { kind, l, start: p, v0: { moved: 0, empty: fromEmpty ? 1 : 0, angle: l.angle || 0, len: l.len || 60, px: l.pivot.x, py: l.pivot.y,
    rot: isSetup() ? baseOf(l, 'rot') : propNow(l, 'rot'), x: isSetup() ? baseOf(l, 'x') : propNow(l, 'x'), y: isSetup() ? baseOf(l, 'y') : propNow(l, 'y'),
    sx: isSetup() ? baseOf(l, 'sx') : propNow(l, 'sx'), sy: isSetup() ? baseOf(l, 'sy') : propNow(l, 'sy') } } as any;
  dragging = true;
}
function spineMove(p: { x: number; y: number }) {
  const a = act!, l = a.l!, v = a.v0;
  if (Math.hypot(p.x - a.start.x, p.y - a.start.y) > 4) v.moved = 1;
  if (!v.moved) return;
  const bone = isBone(l);
  const center = bone ? boneEnds(l).head : (() => { const q = pivotWorld(l); return toScreen(q.x, q.y); })();
  if (a.kind === 's-rot') {
    const a0 = Math.atan2(a.start.y - center.y, a.start.x - center.x), a1 = Math.atan2(p.y - center.y, p.x - center.x);
    let d = ((a1 - a0) * 180) / Math.PI; if (d > 180) d -= 360; if (d < -180) d += 360;
    if (isSetup() && bone) editBoneSetup(l, () => (l.angle = v.angle + (d * Math.PI) / 180));
    else spineSet(l, 'rot', +(v.rot + d).toFixed(2));
  } else if (a.kind === 's-tr') {
    const ip = inv(parentWorld(l)), c0 = toCanvas(a.start.x, a.start.y), c1 = toCanvas(p.x, p.y);
    const d0 = apply(ip, c0.x, c0.y), d1 = apply(ip, c1.x, c1.y), dx = d1.x - d0.x, dy = d1.y - d0.y;
    if (isSetup() && bone) editBoneSetup(l, () => setJoint(l, Math.round(v.px + dx), Math.round(v.py + dy)));
    else { spineSet(l, 'x', Math.round(v.x + dx)); spineSet(l, 'y', Math.round(v.y + dy)); }
  } else if (a.kind === 's-sc') {
    const k = Math.max(0.05, Math.hypot(p.x - center.x, p.y - center.y) / Math.max(8, Math.hypot(a.start.x - center.x, a.start.y - center.y)));
    if (isSetup() && bone) editBoneSetup(l, () => (l.len = Math.max(4, v.len * k)));
    else { spineSet(l, 'sx', +(v.sx * k).toFixed(3)); spineSet(l, 'sy', +(v.sy * k).toFixed(3)); }
  }
  render.motionValues?.();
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
(window as any).__anim = { get project() { return project; }, get selection() { return [...selection]; }, pasteMotion, copyMotion, groupIntoFolder, setParentMany, byId, get view() { return view; }, get t() { return t; }, set t(v: number) { t = v; playing = false; }, importFiles, evaluate, select, showTab, setTool: (x: typeof tool) => { tool = x; renderTools(); }, setRec: (v: boolean) => { if (recording !== v) tlRec.click(); }, pause: () => { playing = false; } };
