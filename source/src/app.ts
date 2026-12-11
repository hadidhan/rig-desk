import { CubismFramework, LogLevel, Option } from '@framework/live2dcubismframework';
import { CubismMatrix44 } from '@framework/math/cubismmatrix44';
import { DeskModel, FileStore, normPath, readJson } from './model';
import { readZip, writeZip, ZipEntry } from './zip';
import { GifEncoder } from './gif';
import { WebPAnimator, canEncodeWebP } from './webp';
import { Mp4Writer, canEncodeMp4 } from './mp4';
import { FaceTracker, INPUTS, BLENDSHAPES, autoMapping, inputRange, MapRow } from './tracking';
import { listRecent, getRecent, saveRecent, deleteRecent } from './store';
import { installTips } from './ui';

// ---------- tiny DOM helper (text is always set as text, never parsed as HTML) ----------
type Attrs = Record<string, any> | null;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Attrs, ...kids: (Node | string | null | false | undefined)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.setAttribute('style', v);
    else if (k.startsWith('on')) (el as any)[k] = v;
    else if (k in el && k !== 'list') (el as any)[k] = v;
    else el.setAttribute(k, String(v));
  }
  for (const c of kids) if (c !== null && c !== false && c !== undefined) el.append(c instanceof Node ? c : document.createTextNode(c));
  return el;
}
const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector(s) as T;
const body = (tab: string) => $(`[data-body="${tab}"]`);
const fmt = (v: number, d = 2) => (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(d));
const sleep = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const baseName = (p: string) => p.split('/').pop() || p;

function toast(msg: string, err = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'show' + (err ? ' err' : '');
  clearTimeout((toast as any)._t);
  (toast as any)._t = setTimeout(() => (t.className = ''), err ? 5200 : 2600);
}

function modal(build: (close: () => void) => Node[]) {
  const m = $('#modal'), card = $('#modalCard');
  const close = () => { m.hidden = true; card.replaceChildren(); };
  card.replaceChildren(...build(close));
  m.hidden = false;
  m.onclick = (e) => { if (e.target === m) close(); };
}

function download(blob: Blob, name: string) {
  const a = h('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

async function share(blob: Blob, name: string) {
  const file = new File([blob], name, { type: blob.type });
  if ((navigator as any).canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); } catch { /* cancelled */ }
  } else download(blob, name);
}

const saved = {
  get<T>(k: string, d: T): T { try { const v = localStorage.getItem('rigdesk:' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k: string, v: unknown) { try { localStorage.setItem('rigdesk:' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

// ---------- GL + Cubism ----------
const canvas = $('#gl') as HTMLCanvasElement;
const stage = $('#stage');
const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: true }) as WebGL2RenderingContext;
if (!gl) { toast('WebGL2 is not available in this browser', true); throw new Error('no webgl2'); }
const opt = new Option();
opt.logFunction = (m: string) => console.log(m);
opt.loggingLevel = LogLevel.LogLevel_Warning;
CubismFramework.startUp(opt);
// 16 MB is the Core default; big rigs (VBridger, many keyforms) need more room
CubismFramework.initialize(128 * 1024 * 1024);
const fbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);

let model: DeskModel | null = null;
let modelLabel = '';
let sourceBlob: Blob | null = null;
const view = { z: 1, tx: 0, ty: 0 };
let paused = false; // clip rendering owns the GL canvas
const dirty = { physics: false, expressions: new Set<string>(), removed: new Set<string>() };

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  let w = Math.round(stage.clientWidth * dpr), hh = Math.round(stage.clientHeight * dpr);
  const cap = 2400 / Math.max(w, hh);
  if (cap < 1) { w = Math.round(w * cap); hh = Math.round(hh * cap); }
  if (canvas.width !== w || canvas.height !== hh) {
    canvas.width = w; canvas.height = hh;
  }
  updateFrameOverlay();
}
new ResizeObserver(resize).observe(stage);

function projection(): CubismMatrix44 {
  const p = new CubismMatrix44();
  p.scale(canvas.height / canvas.width, 1);
  const v = new CubismMatrix44();
  v.scale(view.z, view.z);
  v.translate(view.tx, view.ty);
  p.multiplyByMatrix(v);
  return p;
}

function drawFrame() {
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.clearColor(0, 0, 0, 0);
  gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
  gl.clearDepth(1);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  if (!model) return;
  model.draw(projection(), fbo, [0, 0, canvas.width, canvas.height]);
}

function fit() {
  if (!model) return;
  const cw = model.core.getCanvasWidth(), ch = model.core.getCanvasHeight();
  const screen = canvas.width / canvas.height;
  view.z = Math.min(1, screen / (cw / ch)) * 0.94;
  view.tx = 0; view.ty = 0;
}

// ---------- main loop ----------
const tracker = new FaceTracker();
Object.assign(tracker.settings, saved.get('track', {}));
let last = performance.now(), fpsAcc = 0, fpsN = 0, fpsT = 0;
let live: LiveRec | null = null;
function loop(now: number) {
  requestAnimationFrame(loop);
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (paused) return;
  fpsAcc += dt; fpsN++;
  if (now - fpsT > 500) { $('#fps').textContent = model ? `${Math.round(fpsN / fpsAcc)} fps` : ''; fpsAcc = 0; fpsN = 0; fpsT = now; }
  if (model) {
    if (tracker.running) tracker.step(model); else model.tracking = null;
    model.update(dt);
  } else if (tracker.running) {
    tracker.step(null);
  }
  drawFrame();
  if (live) live.capture(now);
}
requestAnimationFrame(loop);

// ---------- pointer: look / pan / pinch ----------
const pts = new Map<number, { x: number; y: number }>();
let pinch: { d: number; cx: number; cy: number } | null = null;
let lastTap = 0, tapStart = { x: 0, y: 0 }, moved = false, wasPinch = false;
function local(e: PointerEvent) { const r = stage.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
function lookAt(p: { x: number; y: number }) {
  const r = stage.getBoundingClientRect();
  model?.setLookTarget((p.x / r.width) * 2 - 1, 1 - (p.y / r.height) * 2);
}
stage.addEventListener('pointerdown', (e) => {
  if ((e.target as HTMLElement).closest('.hud, #empty')) return;
  stage.setPointerCapture(e.pointerId);
  const p = local(e);
  pts.set(e.pointerId, p);
  if (pts.size === 1) {
    const t = performance.now();
    if (t - lastTap < 300 && Math.hypot(p.x - tapStart.x, p.y - tapStart.y) < 24) { fit(); lastTap = 0; }
    else lastTap = t;
    tapStart = p; moved = false;
    if (e.button === 0) lookAt(p); // press and hold: the model follows your finger / cursor
  }
  if (pts.size === 2) { model?.setLookTarget(0, 0); pinch = pinchState(); wasPinch = true; }
});
function pinchState() {
  const [a, b] = [...pts.values()];
  return { d: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
}
stage.addEventListener('pointermove', (e) => {
  if (!pts.has(e.pointerId)) return;
  const prev = pts.get(e.pointerId)!;
  const p = local(e);
  pts.set(e.pointerId, p);
  const H = stage.clientHeight;
  if (Math.hypot(p.x - tapStart.x, p.y - tapStart.y) > 8) { moved = true; lastTap = 0; }
  if (pts.size === 2 && pinch) {
    const n = pinchState();
    zoomAt(n.cx, n.cy, n.d / Math.max(1, pinch.d));
    view.tx += (2 * (n.cx - pinch.cx)) / H; view.ty -= (2 * (n.cy - pinch.cy)) / H;
    pinch = n;
  } else if (pts.size === 1) {
    // right or middle mouse button moves the model; one finger / left button makes it look
    if (e.pointerType === 'mouse' && e.buttons & 6) { view.tx += (2 * (p.x - prev.x)) / H; view.ty -= (2 * (p.y - prev.y)) / H; }
    else if (!wasPinch) lookAt(p);
  }
});
const up = (e: PointerEvent) => {
  pts.delete(e.pointerId);
  if (pts.size < 2) pinch = null;
  if (!pts.size) { model?.setLookTarget(0, 0); wasPinch = false; if (moved) lastTap = 0; }
};
stage.addEventListener('pointerup', up);
stage.addEventListener('pointercancel', up);
stage.addEventListener('wheel', (e) => { e.preventDefault(); const p = local(e as any); zoomAt(p.x, p.y, Math.exp(-e.deltaY * 0.0015)); }, { passive: false });
stage.addEventListener('contextmenu', (e) => e.preventDefault());
function zoomAt(sx: number, sy: number, k: number) {
  const W = stage.clientWidth, H = stage.clientHeight;
  const vx = ((2 * sx) / W - 1) * (W / H), vy = 1 - (2 * sy) / H;
  const nz = Math.min(20, Math.max(0.1, view.z * k));
  view.tx = vx - (nz * (vx - view.tx)) / view.z;
  view.ty = vy - (nz * (vy - view.ty)) / view.z;
  view.z = nz;
}

$('#hudFit').onclick = fit;
const BGS = ['bg-checker', 'bg-white', 'bg-black', 'bg-green'];
let bgIndex = 0;
$('#hudBg').onclick = () => { stage.classList.remove(BGS[bgIndex]); bgIndex = (bgIndex + 1) % BGS.length; stage.classList.add(BGS[bgIndex]); };

// ---------- background image / GIF / video ----------
interface BgMedia { kind: 'image' | 'gif' | 'video'; el: HTMLImageElement | HTMLVideoElement; url: string; name: string; frames?: { bmp: ImageBitmap; t: number }[]; dur?: number; }
let bgMedia: BgMedia | null = null;
let bgFit: 'cover' | 'contain' = 'cover';
const bgInput = h('input', { type: 'file', accept: 'image/*,video/*,.gif,.mp4,.webm,.mov', hidden: true });
document.body.append(bgInput);
bgInput.onchange = () => { const f = bgInput.files?.[0]; bgInput.value = ''; if (f) setBgMedia(f); };
async function setBgMedia(file: File) {
  clearBgMedia();
  const url = URL.createObjectURL(file);
  try {
    if (/^video\//.test(file.type) || /\.(mp4|webm|mov)$/i.test(file.name)) {
      const v = h('video', { src: url, muted: true, loop: true, autoplay: true, playsInline: true });
      await new Promise<void>((res, rej) => { v.onloadeddata = () => res(); v.onerror = () => rej(new Error('This video cannot be played here')); });
      v.play().catch(() => {});
      bgMedia = { kind: 'video', el: v, url, name: file.name };
    } else {
      const img = h('img', { src: url, alt: '' });
      await img.decode();
      const gif = /gif/i.test(file.type) || /\.gif$/i.test(file.name);
      bgMedia = { kind: gif ? 'gif' : 'image', el: img, url, name: file.name };
      const ID = (window as any).ImageDecoder;
      if (gif && ID) {
        // decode every GIF frame so recordings follow the GIF's own timing
        const dec = new ID({ data: await file.arrayBuffer(), type: 'image/gif' });
        await dec.tracks.ready;
        const n = dec.tracks.selectedTrack.frameCount;
        const frames: { bmp: ImageBitmap; t: number }[] = [];
        let t = 0;
        for (let i = 0; i < n; i++) {
          const { image } = await dec.decode({ frameIndex: i });
          frames.push({ bmp: await createImageBitmap(image), t });
          t += Math.max(20, (image.duration ?? 100000) / 1000);
          image.close();
        }
        bgMedia.frames = frames; bgMedia.dur = t;
      }
    }
    $('#bgLayer').replaceChildren(bgMedia.el);
    stage.style.setProperty('--fit', bgFit);
    toast(`Background: ${file.name}`);
    buildModelTab(); buildRecordTab();
  } catch (e: any) { URL.revokeObjectURL(url); bgMedia = null; toast(e.message || String(e), true); }
}
function clearBgMedia() {
  if (!bgMedia) return;
  bgMedia.frames?.forEach((f) => f.bmp.close());
  URL.revokeObjectURL(bgMedia.url);
  bgMedia = null;
  $('#bgLayer').replaceChildren();
  if (rec.bg === 'media') rec.bg = 'transparent';
  buildRecordTab();
}
/** Draw the stage background into a recording frame. rect is in GL canvas pixels; tMs picks the GIF frame. */
function drawBg(ctx: CanvasRenderingContext2D, rect: { x: number; y: number; w: number; h: number }, ow: number, oh: number, tMs?: number) {
  if (!bgMedia) return;
  const el = bgMedia.el;
  const bw = el instanceof HTMLVideoElement ? el.videoWidth : el.naturalWidth;
  const bh = el instanceof HTMLVideoElement ? el.videoHeight : el.naturalHeight;
  if (!bw || !bh) return;
  const k = stage.clientWidth / canvas.width; // canvas px -> css px
  const W = stage.clientWidth, H = stage.clientHeight;
  const sc = bgFit === 'cover' ? Math.max(W / bw, H / bh) : Math.min(W / bw, H / bh);
  const ox = (W - bw * sc) / 2, oy = (H - bh * sc) / 2;
  const sx = (rect.x * k - ox) / sc, sy = (rect.y * k - oy) / sc, sw = (rect.w * k) / sc, sh = (rect.h * k) / sc;
  let src: CanvasImageSource = el;
  if (bgMedia.frames && tMs !== undefined && bgMedia.dur) {
    const t = tMs % bgMedia.dur;
    let f = bgMedia.frames[0];
    for (const fr of bgMedia.frames) { if (fr.t <= t) f = fr; else break; }
    src = f.bmp;
  }
  // clip the source rect to the picture and move the destination with it
  const cx0 = Math.max(0, sx), cy0 = Math.max(0, sy), cx1 = Math.min(bw, sx + sw), cy1 = Math.min(bh, sy + sh);
  if (cx1 <= cx0 || cy1 <= cy0) return;
  const dx = ((cx0 - sx) / sw) * ow, dy = ((cy0 - sy) / sh) * oh, dw = ((cx1 - cx0) / sw) * ow, dh = ((cy1 - cy0) / sh) * oh;
  ctx.drawImage(src, cx0, cy0, cx1 - cx0, cy1 - cy0, dx, dy, dw, dh);
}
function seekVideo(v: HTMLVideoElement, t: number): Promise<void> {
  return new Promise((res) => {
    const done = () => { v.removeEventListener('seeked', done); res(); };
    v.addEventListener('seeked', done);
    v.currentTime = t;
    setTimeout(done, 400);
  });
}

// ---------- full view ----------
function setFull(on: boolean) {
  document.body.classList.toggle('full', on);
  $('#hudFull').textContent = on ? 'Show menus' : 'Full view';
}
$('#hudFull').onclick = () => setFull(!document.body.classList.contains('full'));
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && document.body.classList.contains('full')) setFull(false); });

// ---------- guide ----------
$('#btnHelp').onclick = () => modal((close) => {
  const sec = (t: string, ...steps: string[]) => h('details', { class: 'ps' }, h('summary', null, t), h('ol', { class: 'inner guide' }, ...steps.map((x) => h('li', null, x))));
  return [h('h3', null, 'How to work in Rig Desk'),
    h('p', { class: 'muted' }, 'Rig Desk never changes your original files. Every edit lives in the app until you tap Export revised ZIP.'),
    sec('Check a model', 'Open the model ZIP (or drop the folder).', 'Params: drag sliders to test every deformer. Pinned sliders stay put; tap Pin to release.', 'Parts: hide parts to look for holes or clipping.', 'Physics → Shake test: sways the head so hair and accessories move.', 'On the stage: press and hold (one finger or left click) and the model follows. Two fingers, or right-click drag, move the model; pinch or mouse wheel to zoom; double-tap to reset.'),
    sec('Fix physics that feels wrong', 'Open Physics and expand the group, e.g. "Hair Front".', 'Too stiff → raise Mobility a little (0.9 → 0.95). Too floppy → lower it.', 'Swing too slow → lower Delay. Too fast → raise Delay.', 'Moves too little → raise the output Scale. Too much → lower it.', 'Run Shake test after each change. Reset to original if lost.', 'Model tab → Export revised ZIP. Send that ZIP to the client.'),
    sec('Add or fix an expression', 'Params: drag the sliders for the look you want (they become pinned).', 'Motion → New from pinned sliders, give it a name.', 'Edit expression: change values, blend (Add / Multiply / Overwrite) and fade times.', 'Export revised ZIP: the expression is added to model3.json.'),
    sec('Toggles', 'Motion → Toggles, or the Toggles button on the stage.', 'Expressions can be stacked as toggles, like VTube Studio hotkeys.', 'Tap ★ on any parameter in Params to show it as a switch.'),
    sec('Face tracking (incl. VBridger)', 'Track → Start camera. Look straight ahead, tap Set neutral.', 'The camera zooms to your face: yellow lines = eyes, green = mouth, red dots = pupils.', 'Mapping lists which camera input drives which parameter. VBridger parameters (funnel, pucker/widen, press/lip open, shrug, jaw, mouth X, cheek puff) are found by name.', 'Change In/Out ranges to make a movement stronger or weaker, or flip it by swapping Out min and max.'),
    sec('Record a clip', 'Record: choose ratio, size and fps. Fit the model inside the yellow frame.', 'Background: transparent, a colour, or your own image / GIF / video (Model tab → Stage background).', 'Pick a motion or "what is on screen now", then Render GIF, WebP or MP4.', 'Live recording captures what you do in real time (tracking, dragging).'),
    h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { class: 'btn primary', onclick: close }, 'Close'))];
});

// ---------- tabs ----------
let activeTab = 'model';
$('#tabs').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button') as HTMLButtonElement;
  if (!b) return;
  activeTab = b.dataset.tab!;
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('on', x === b));
  document.querySelectorAll<HTMLElement>('.tab-body').forEach((x) => (x.hidden = x.dataset.body !== activeTab));
  updateFrameOverlay();
});

// ---------- opening models ----------
const inZip = $('#inZip') as HTMLInputElement, inFiles = $('#inFiles') as HTMLInputElement, inDir = $('#inDir') as HTMLInputElement;
function pick(kind: string) { (kind === 'zip' ? inZip : kind === 'dir' ? inDir : inFiles).click(); }
document.querySelectorAll<HTMLButtonElement>('[data-open]').forEach((b) => (b.onclick = () => pick(b.dataset.open!)));
$('#btnOpen').onclick = () => modal((close) => [
  h('h3', null, 'Open a model'),
  h('p', { class: 'muted' }, 'A ZIP of the model folder is the easiest on a tablet.'),
  h('div', { class: 'row wrap' },
    h('button', { class: 'btn primary', onclick: () => { close(); pick('zip'); } }, 'Open ZIP'),
    h('button', { class: 'btn', onclick: () => { close(); pick('files'); } }, 'Pick files'),
    h('button', { class: 'btn', onclick: () => { close(); pick('dir'); } }, 'Pick folder')),
]);
inZip.onchange = async () => { const f = inZip.files?.[0]; inZip.value = ''; if (f) openZipBlob(f, f.name.replace(/\.zip$/i, '')); };
const onMany = async (input: HTMLInputElement) => {
  const files = [...(input.files || [])]; input.value = '';
  if (!files.length) return;
  if (files.length === 1 && /\.zip$/i.test(files[0].name)) return openZipBlob(files[0], files[0].name.replace(/\.zip$/i, ''));
  const entries: ZipEntry[] = [];
  for (const f of files) entries.push({ path: (f as any).webkitRelativePath || f.name, data: new Uint8Array(await f.arrayBuffer()) });
  await openEntries(entries, null);
};
inFiles.onchange = () => onMany(inFiles);
inDir.onchange = () => onMany(inDir);

let dragDepth = 0;
const isFileDrag = (e: DragEvent) => [...(e.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragenter', (e) => { if (!isFileDrag(e)) return; e.preventDefault(); dragDepth++; $('#drop').hidden = false; });
window.addEventListener('dragover', (e) => { if (isFileDrag(e)) e.preventDefault(); });
window.addEventListener('dragleave', (e) => { if (!isFileDrag(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('#drop').hidden = true; });
window.addEventListener('drop', async (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault(); dragDepth = 0; $('#drop').hidden = true;
  const items = [...(e.dataTransfer?.items || [])].map((it) => (it as any).webkitGetAsEntry?.()).filter(Boolean);
  const files: { path: string; file: File }[] = [];
  const walk = async (entry: any, prefix: string): Promise<void> => {
    if (entry.isFile) { const f: File = await new Promise((res, rej) => entry.file(res, rej)); files.push({ path: prefix + f.name, file: f }); }
    else if (entry.isDirectory) {
      const reader = entry.createReader();
      let batch: any[];
      do { batch = await new Promise((res, rej) => reader.readEntries(res, rej)); for (const c of batch) await walk(c, prefix + entry.name + '/'); } while (batch.length);
    }
  };
  try {
    if (items.length) for (const it of items) await walk(it, '');
    else for (const f of e.dataTransfer?.files || []) files.push({ path: f.name, file: f });
  } catch (err: any) { toast(`Could not read the dropped files: ${err.message || err}`, true); return; }
  if (files.length === 1 && /\.zip$/i.test(files[0].path)) return openZipBlob(files[0].file, files[0].file.name.replace(/\.zip$/i, ''));
  if (files.length && files.every((f) => /\.(png|jpe?g|webp|gif|mp4|webm|mov)$/i.test(f.path)) && files.length === 1) return setBgMedia(files[0].file);
  const entries: ZipEntry[] = [];
  for (const f of files) entries.push({ path: f.path, data: new Uint8Array(await f.file.arrayBuffer()) });
  if (entries.length) openEntries(entries, null);
});

async function openZipBlob(blob: Blob, label: string) {
  try {
    toast('Opening…');
    const entries = await readZip(await blob.arrayBuffer());
    await openEntries(entries, blob, label);
  } catch (e: any) { toast(e.message || String(e), true); }
}

async function openEntries(entries: ZipEntry[], zipBlob: Blob | null, label?: string) {
  const store = new FileStore(entries);
  const jsons = store.modelJsons();
  if (!jsons.length) { toast('No .model3.json found in what you picked', true); return; }
  let path = jsons[0];
  if (jsons.length > 1) {
    path = await new Promise<string>((res) => modal((close) => [
      h('h3', null, 'Which model?'),
      ...jsons.map((j) => h('div', { class: 'list-item', onclick: () => { close(); res(j); } }, h('span', { class: 't' }, j))),
    ]));
  }
  try {
    const m = await DeskModel.load(store, path, gl, canvas.width, canvas.height);
    if (model) { tracker.running && (model.tracking = null); model.dispose(); }
    model = m;
    modelLabel = label || baseName(path).replace(/\.model3\.json$/i, '');
    dirty.physics = false; dirty.expressions.clear(); dirty.removed.clear();
    sourceBlob = zipBlob;
    {
      // keep the user's mapping, and add rows for anything new the auto-mapper finds (e.g. tongue)
      const auto = autoMapping(m);
      const mine = saved.get<MapRow[] | null>(`map2:${modelLabel}`, null);
      tracker.rows = mine ? [...mine, ...auto.filter((a) => !mine.some((r) => r.param === a.param))] : auto;
    }
    fit();
    $('#empty').hidden = true;
    $('#modelName').textContent = modelLabel;
    ($('#btnExport') as HTMLButtonElement).disabled = false;
    buildAll();
    toast(`Opened ${modelLabel}`);
    const toSave = zipBlob || (await writeZip(entries));
    saveRecent(modelLabel, toSave).then(renderRecent);
  } catch (e: any) {
    console.error(e);
    const msg = e?.message || String(e);
    const details = [`Error: ${msg}`, `Model: ${path}`, `Files: ${entries.length}`,
      `Device: ${navigator.userAgent}`, `WebGL max texture: ${gl.getParameter(gl.MAX_TEXTURE_SIZE)}`,
      `Cubism Core: ${((window as any).Live2DCubismCore?.Version?.csmGetVersion?.() >>> 0).toString(16)}`].join('\n');
    modal((close) => [h('h3', null, 'This model could not be opened'), h('p', null, msg),
      h('details', null, h('summary', { class: 'muted' }, 'Technical details'), h('pre', { class: 'details' }, details)),
      h('div', { class: 'row wrap', style: 'margin-top:12px' },
        h('button', { class: 'btn', onclick: () => navigator.clipboard?.writeText(details).then(() => toast('Copied')).catch(() => toast('Copy not allowed here', true)) }, 'Copy details'),
        h('button', { class: 'btn primary', onclick: close }, 'Close'))]);
  }
}

async function renderRecent() {
  const items = await listRecent();
  const build = (wrap: HTMLElement) => {
    wrap.replaceChildren();
    if (!items.length) return;
    wrap.append(h('h2', null, 'Recent on this device'));
    for (const it of items) {
      wrap.append(h('div', { class: 'list-item', onclick: async () => {
        const full = await getRecent(it.id);
        if (full?.blob) openZipBlob(full.blob, it.name); else toast('That copy is gone', true);
      } },
      h('span', { class: 't' }, it.name),
      h('small', null, `${(it.size / 1048576).toFixed(1)} MB · ${new Date(it.date).toLocaleDateString()}`),
      h('button', { class: 'btn small', onclick: async (e: Event) => { e.stopPropagation(); await deleteRecent(it.id); renderRecent(); } }, 'Remove')));
    }
  };
  build($('#recentEmpty'));
  const r = document.getElementById('recentModel');
  if (r) build(r);
}

// ---------- panels ----------
function buildAll() {
  buildModelTab(); buildParamsTab(); buildPartsTab(); buildMotionTab(); buildPhysicsTab(); buildRecordTab(); buildTrackTab();
}

function buildModelTab() {
  const b = body('model');
  b.replaceChildren();
  if (!model) {
    b.append(h('p', { class: 'note' }, 'Open a model to start. ZIP, loose files, or a folder all work.'),
      h('div', { class: 'row wrap' }, h('button', { class: 'btn primary', onclick: () => pick('zip') }, 'Open ZIP'), h('button', { class: 'btn', onclick: () => pick('files') }, 'Pick files')),
      h('div', { id: 'recentModel', class: 'recent' }));
    renderRecent();
    return;
  }
  const m = model;
  const refs = m.settingJson.FileReferences || {};
  const dl = h('dl', { class: 'kv' });
  const add = (k: string, v: string) => dl.append(h('dt', null, k), h('dd', null, v));
  add('Model file', baseName(m.modelPath));
  try { const ci = (m.core.getModel() as any).canvasinfo; add('Canvas', `${Math.round(ci.CanvasWidth)} × ${Math.round(ci.CanvasHeight)} px`); } catch { /* older core */ }
  add('Parameters', String(m.params.length));
  add('Parts', String(m.parts.length));
  add('Art meshes', String(m.core.getDrawableCount()));
  add('Textures', String((refs.Textures || []).length));
  add('Motions', String(m.motionList.length));
  add('Expressions', String(m.expressionJson.size));
  add('Physics groups', String(m.physicsJson?.PhysicsSettings?.length ?? 0));
  add('Pose', refs.Pose ? 'yes' : 'no');
  b.append(h('h2', null, 'This model'), h('div', { class: 'card' }, dl));

  const changes = h('div', { class: 'status', id: 'changes' });
  b.append(h('h2', null, 'Revisions'), changes,
    h('div', { class: 'row wrap' },
      h('button', { class: 'btn primary', onclick: exportZip }, 'Export revised ZIP'),
      m.physicsJson ? h('button', { class: 'btn', onclick: () => download(new Blob([JSON.stringify(m.physicsJson, null, '\t')], { type: 'application/json' }), baseName(m.physicsPath!)) }, 'physics3.json') : null));
  updateChanges();

  b.append(h('h2', null, 'Open another'),
    h('div', { class: 'row wrap' }, h('button', { class: 'btn', onclick: () => pick('zip') }, 'Open ZIP'), h('button', { class: 'btn', onclick: () => pick('files') }, 'Pick files'), h('button', { class: 'btn', onclick: () => pick('dir') }, 'Pick folder')),
    h('div', { id: 'recentModel', class: 'recent' }));
  renderRecent();

  const custom = h('input', { type: 'color', value: '#808080', oninput: (e: any) => { stage.style.setProperty('--custom-bg', e.target.value); setBg('bg-custom'); } });
  const fitSel = h('select', { onchange: (e: any) => { bgFit = e.target.value; stage.style.setProperty('--fit', bgFit); } }, h('option', { value: 'cover', selected: bgFit === 'cover' }, 'Fill (crop)'), h('option', { value: 'contain', selected: bgFit === 'contain' }, 'Fit (whole picture)'));
  b.append(h('h2', null, 'Stage background'), h('div', { class: 'chips' },
    ...[['Checker', 'bg-checker'], ['White', 'bg-white'], ['Black', 'bg-black'], ['Green', 'bg-green']].map(([n, c]) => h('button', { class: 'chip', onclick: () => setBg(c) }, n)), custom),
    h('div', { class: 'row wrap', style: 'margin-top:8px' },
      h('button', { class: 'btn', onclick: () => bgInput.click() }, bgMedia ? 'Change picture / video' : 'Picture, GIF or video…'),
      bgMedia ? h('button', { class: 'btn danger', onclick: () => { clearBgMedia(); buildModelTab(); } }, 'Remove') : null),
    bgMedia ? h('div', { class: 'row', style: 'margin-top:8px' }, h('span', { class: 'muted grow' }, bgMedia.name), fitSel) : h('p', { class: 'note' }, 'Your own picture, animated GIF or MP4 sits behind the model and can be recorded with it.'),
  h('p', { class: 'status' }, 'Cubism Core and Framework © Live2D Inc., used under the Live2D Proprietary and Open Software licenses.'));
}
function setBg(c: string) { stage.classList.remove(...BGS, 'bg-custom'); stage.classList.add(c); const i = BGS.indexOf(c); if (i >= 0) bgIndex = i; }

function updateChanges() {
  const el = document.getElementById('changes');
  if (!el) return;
  const list: string[] = [];
  if (dirty.physics) list.push('physics edited');
  if (dirty.expressions.size) list.push(`expressions: ${[...dirty.expressions].join(', ')}`);
  if (dirty.removed.size) list.push(`removed: ${[...dirty.removed].join(', ')}`);
  el.textContent = list.length ? `Unsaved changes: ${list.join(' · ')}` : 'No changes yet. Edits to physics and expressions show here.';
}

// ---- Params ----
let paramRows: { i: number; row: HTMLElement; range: HTMLInputElement; val: HTMLElement }[] = [];
function buildParamsTab() {
  const b = body('params');
  b.replaceChildren();
  paramRows = [];
  if (!model) return;
  const m = model;
  const search = h('input', { type: 'search', placeholder: 'Search parameters', oninput: () => {
    const q = search.value.toLowerCase();
    for (const r of paramRows) { const p = m.params[r.i]; r.row.hidden = !!q && !(p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q)); }
  } });
  b.append(h('div', { class: 'row' }, search, h('button', { class: 'btn small', onclick: () => { m.overrides.clear(); paramRows.forEach((r) => r.row.classList.remove('pinned')); } }, 'Unpin all')),
    h('p', { class: 'note' }, 'Drag a slider to hold a value (pinned). Tap Pin to let motions, blink and tracking drive it again.'));
  const groups = new Map<string, typeof m.params>();
  for (const p of m.params) { const g = p.group || 'Parameters'; if (!groups.has(g)) groups.set(g, []); groups.get(g)!.push(p); }
  for (const [g, list] of groups) {
    if (groups.size > 1) b.append(h('div', { class: 'group-title' }, g));
    for (const p of list) {
      const val = h('span', { class: 'val' }, fmt(p.def));
      const range = h('input', { type: 'range', min: p.min, max: p.max, step: (p.max - p.min) / 400, value: p.def });
      const row = h('div', { class: 'prow' });
      const pin = h('button', { class: 'pin', title: 'Pin / unpin' }, 'Pin');
      range.oninput = () => { m.overrides.set(p.index, +range.value); row.classList.add('pinned'); val.textContent = fmt(+range.value); };
      range.ondblclick = () => { m.overrides.set(p.index, p.def); range.value = String(p.def); row.classList.add('pinned'); };
      pin.onclick = () => {
        if (m.overrides.has(p.index)) { m.overrides.delete(p.index); row.classList.remove('pinned'); }
        else { m.overrides.set(p.index, +range.value); row.classList.add('pinned'); }
      };
      const star = h('button', { class: 'star' + (favToggles().includes(p.id) ? ' on' : ''), title: 'Show as a toggle switch' }, '★');
      star.onclick = () => { const f = favToggles(); const k = f.indexOf(p.id); if (k >= 0) f.splice(k, 1); else f.push(p.id); saved.set(`toggles:${modelLabel}`, f); star.classList.toggle('on', k < 0); toast(k < 0 ? `${p.name} added to Toggles` : `${p.name} removed from Toggles`); };
      row.append(h('div', { class: 'name' }, h('span', null, p.name, ' ', star), h('small', null, p.name !== p.id ? p.id : `${fmt(p.min)} … ${fmt(p.max)}`)), range, val, pin);
      b.append(row);
      paramRows.push({ i: p.index, row, range, val });
    }
  }
}
setInterval(() => {
  if (!model || activeTab !== 'params' || paused) return;
  for (const r of paramRows) {
    if (r.row.hidden || model.overrides.has(r.i)) continue;
    const v = model.core.getParameterValueByIndex(r.i);
    r.range.value = String(v); r.val.textContent = fmt(v);
  }
}, 120);

// ---- Parts ----
function buildPartsTab() {
  const b = body('parts');
  b.replaceChildren();
  if (!model) return;
  const m = model;
  const search = h('input', { type: 'search', placeholder: 'Search parts' });
  const rows: { p: (typeof m.parts)[0]; row: HTMLElement }[] = [];
  search.oninput = () => { const q = search.value.toLowerCase(); rows.forEach(({ p, row }) => (row.hidden = !!q && !(p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q)))); };
  b.append(h('div', { class: 'row' }, search, h('button', { class: 'btn small', onclick: () => { m.partOverrides.clear(); buildPartsTab(); } }, 'Reset')),
    h('p', { class: 'note' }, 'Hide or fade parts to check what is underneath. This does not change the model file.'));
  for (const p of m.parts) {
    const range = h('input', { type: 'range', min: 0, max: 1, step: 0.01, value: m.partOverrides.get(p.index) ?? 1 });
    const val = h('span', { class: 'val' }, '');
    const row = h('div', { class: 'prow' + (m.partOverrides.has(p.index) ? ' pinned' : '') });
    const eye = h('button', { class: 'pin', title: 'Show / hide' }, m.partOverrides.get(p.index) === 0 ? 'Off' : 'On');
    range.oninput = () => { m.partOverrides.set(p.index, +range.value); row.classList.add('pinned'); val.textContent = fmt(+range.value); eye.textContent = +range.value === 0 ? 'Off' : 'On'; };
    eye.onclick = () => {
      if (m.partOverrides.get(p.index) === 0) { m.partOverrides.delete(p.index); range.value = '1'; row.classList.remove('pinned'); eye.textContent = 'On'; val.textContent = ''; }
      else { m.partOverrides.set(p.index, 0); range.value = '0'; row.classList.add('pinned'); eye.textContent = 'Off'; }
    };
    row.append(h('div', { class: 'name' }, h('span', null, p.name), h('small', null, p.name !== p.id ? p.id : '')), range, val, eye);
    b.append(row);
    rows.push({ p, row });
  }
}

// ---- Motion & expressions ----
function buildMotionTab() {
  const b = body('motion');
  b.replaceChildren();
  if (!model) return;
  const m = model;
  const toggle = (label: string, key: 'autoIdle' | 'useBlink' | 'useBreath' | 'usePhysics' | 'useLook') => {
    const c = h('button', { class: 'chip' + (m[key] ? ' on' : '') }, label);
    c.onclick = () => { m[key] = !m[key]; c.classList.toggle('on', m[key]); };
    return c;
  };
  const tg = h('div');
  renderToggles(tg);
  b.append(h('h2', null, 'Toggles'), tg);
  b.append(h('h2', null, 'Automatic'), h('div', { class: 'chips' }, toggle('Idle motion', 'autoIdle'), toggle('Blink', 'useBlink'), toggle('Breath', 'useBreath'), toggle('Physics', 'usePhysics'), toggle('Follow pointer', 'useLook')));

  // expressions
  const exWrap = h('div', { class: 'chips' });
  const renderEx = () => {
    exWrap.replaceChildren(h('button', { class: 'chip' + (!m.currentExpression ? ' on' : ''), onclick: () => { m.setExpression(null); renderEx(); } }, 'None'));
    for (const name of m.expressionJson.keys()) {
      exWrap.append(h('button', { class: 'chip' + (m.currentExpression === name ? ' on' : ''), onclick: () => { m.setExpression(name); renderEx(); } }, name));
    }
  };
  renderEx();
  const editor = h('div');
  const exSelect = () => h('select', null, ...[...m.expressionJson.keys()].map((n) => h('option', { value: n }, n)));
  b.append(h('h2', null, 'Expressions'), exWrap,
    h('div', { class: 'row wrap', style: 'margin-top:8px' },
      m.expressionJson.size ? h('button', { class: 'btn small', onclick: () => { const s = exSelect(); modal((close) => [h('h3', null, 'Edit which expression?'), s, h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { class: 'btn primary', onclick: () => { close(); editExpression(s.value, editor, renderEx); } }, 'Edit'))]); } }, 'Edit expression') : null,
      h('button', { class: 'btn small', onclick: () => newExpressionFromPins(editor, renderEx) }, 'New from pinned sliders')),
    editor);

  // motions
  b.append(h('h2', null, 'Motions'));
  if (!m.motionList.length) b.append(h('p', { class: 'status' }, 'This model has no motion files.'));
  const loop = h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: m.loopMotion, onchange: (e: any) => (m.loopMotion = e.target.checked) }), 'Loop the motion I play');
  b.append(h('div', { class: 'row wrap' }, loop, h('button', { class: 'btn small', onclick: () => { m.playMotion(null); renderMo(); } }, 'Stop')));
  const moWrap = h('div');
  const renderMo = () => {
    moWrap.replaceChildren();
    let group = '';
    for (const info of m.motionList) {
      if (info.group !== group) { group = info.group; moWrap.append(h('div', { class: 'group-title' }, group || '(no group)')); }
      moWrap.append(h('div', { class: 'list-item' + (m.playing?.key === info.key ? ' on' : ''), onclick: () => { m.playMotion(info); renderMo(); } },
        h('span', { class: 't' }, baseName(info.file).replace(/\.motion3\.json$/i, '')),
        h('small', { class: 'muted' }, `${info.duration.toFixed(2)} s${info.loop ? ' · loop' : ''}`)));
    }
  };
  renderMo();
  b.append(moWrap);
}

// ---- Toggles: expressions that stack (like VTube Studio hotkeys) + switch-like parameters ----
const TOGGLE_RE = /toggle|switch|on.?off|hide|show|\btog|切替|切り替え|オン|オフ|表示/i;
function favToggles(): string[] { return saved.get<string[]>(`toggles:${modelLabel}`, []); }
function toggleParams() {
  if (!model) return [];
  const fav = favToggles();
  return model.params.filter((p) => fav.includes(p.id) || (fav.length === 0 && (TOGGLE_RE.test(p.id) || TOGGLE_RE.test(p.name) || TOGGLE_RE.test(p.group))));
}
function renderToggles(el: HTMLElement) {
  el.replaceChildren();
  if (!model) { el.append(h('p', { class: 'status' }, 'Open a model first.')); return; }
  const m = model;
  const ex = [...m.expressionJson.keys()];
  const params = toggleParams();
  if (ex.length) {
    const wrap = h('div', { class: 'chips' });
    for (const name of ex) {
      const c = h('button', { class: 'chip' + (m.toggleOn.has(name) ? ' on' : '') }, name);
      c.onclick = () => { if (m.toggleOn.has(name)) m.toggleOn.delete(name); else m.toggleOn.add(name); c.classList.toggle('on', m.toggleOn.has(name)); };
      wrap.append(c);
    }
    el.append(h('div', { class: 'muted', style: 'margin-bottom:6px' }, 'Expressions (several can be on at once)'), wrap);
  }
  if (params.length) {
    const wrap = h('div', { class: 'chips' });
    for (const p of params) {
      const on = m.overrides.get(p.index) === p.max;
      const c = h('button', { class: 'chip' + (on ? ' on' : '') }, p.name);
      c.onclick = () => {
        const isOn = m.overrides.get(p.index) === p.max;
        if (isOn) m.overrides.delete(p.index); else m.overrides.set(p.index, p.max);
        c.classList.toggle('on', !isOn);
      };
      wrap.append(c);
    }
    el.append(h('div', { class: 'muted', style: 'margin:10px 0 6px' }, 'Switch parameters'), wrap);
  }
  if (!ex.length && !params.length) el.append(h('p', { class: 'status' }, 'No toggles found. In Params, tap ★ on any parameter to make it a switch here.'));
  else el.append(h('p', { class: 'note' }, 'Tap ★ in Params to choose which parameters appear here.'));
}
$('#hudToggles').onclick = () => {
  const pop = $('#togglePop');
  pop.hidden = !pop.hidden;
  if (!pop.hidden) { renderToggles(pop); pop.prepend(h('div', { class: 'row' }, h('strong', { class: 'grow' }, 'Toggles'), h('button', { class: 'btn small', onclick: () => (pop.hidden = true) }, 'Close'))); }
};

function newExpressionFromPins(editor: HTMLElement, after: () => void) {
  const m = model!;
  if (!m.overrides.size) { toast('Pin some sliders in Params first, then come back'); return; }
  const name = h('input', { type: 'text', placeholder: 'e.g. Blush' });
  modal((close) => [h('h3', null, 'New expression'), h('p', { class: 'muted' }, `Uses the ${m.overrides.size} pinned parameter(s) as the difference from default.`), name,
    h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { class: 'btn primary', onclick: () => {
      const n = name.value.trim();
      if (!n) return;
      if (m.expressionJson.has(n)) { toast('That name already exists', true); return; }
      const params = [...m.overrides].map(([i, v]) => ({ Id: m.params[i].id, Value: +(v - m.params[i].def).toFixed(3), Blend: 'Add' }));
      m.expressionJson.set(n, { Type: 'Live2D Expression', FadeInTime: 0.5, FadeOutTime: 0.5, Parameters: params });
      m.expressionFile.set(n, `expressions/${n.replace(/[^\w\-]+/g, '_')}.exp3.json`);
      m.rebuildExpression(n);
      dirty.expressions.add(n); dirty.removed.delete(n); updateChanges();
      m.overrides.clear(); paramRows.forEach((r) => r.row.classList.remove('pinned'));
      m.setExpression(n);
      close(); after(); editExpression(n, editor, after);
    } }, 'Create'), h('button', { class: 'btn', onclick: close }, 'Cancel'))]);
}

function editExpression(name: string, editor: HTMLElement, after: () => void) {
  const m = model!;
  const json = m.expressionJson.get(name);
  if (!json) return;
  json.Parameters = json.Parameters || [];
  m.setExpression(name); after();
  const commit = () => { m.rebuildExpression(name); dirty.expressions.add(name); updateChanges(); };
  const table = h('table', { class: 'pt' });
  const render = () => {
    table.replaceChildren(h('tr', null, h('th', null, 'Parameter'), h('th', null, 'Value'), h('th', null, 'Blend'), h('th', null, '')));
    json.Parameters.forEach((p: any, k: number) => {
      const sel = h('select', { onchange: (e: any) => { p.Id = e.target.value; commit(); } }, ...m.params.map((x) => h('option', { value: x.id, selected: x.id === p.Id }, x.name)));
      table.append(h('tr', null, h('td', null, sel),
        h('td', null, h('input', { type: 'number', step: 0.05, value: p.Value, oninput: (e: any) => { p.Value = +e.target.value; commit(); } })),
        h('td', null, h('select', { onchange: (e: any) => { p.Blend = e.target.value; commit(); } }, ...['Add', 'Multiply', 'Overwrite'].map((x) => h('option', { value: x, selected: (p.Blend || 'Add') === x }, x)))),
        h('td', null, h('button', { class: 'btn small danger', onclick: () => { json.Parameters.splice(k, 1); commit(); render(); } }, '✕'))));
    });
  };
  render();
  editor.replaceChildren(h('div', { class: 'card', style: 'margin-top:10px' },
    h('div', { class: 'row' }, h('strong', { class: 'grow' }, `Editing: ${name}`), h('button', { class: 'btn small', onclick: () => editor.replaceChildren() }, 'Done')),
    h('div', { class: 'grid2', style: 'margin:8px 0' },
      h('label', { class: 'field' }, 'Fade in (s)', h('input', { type: 'number', step: 0.1, min: 0, value: json.FadeInTime ?? 1, oninput: (e: any) => { json.FadeInTime = +e.target.value; commit(); } })),
      h('label', { class: 'field' }, 'Fade out (s)', h('input', { type: 'number', step: 0.1, min: 0, value: json.FadeOutTime ?? 1, oninput: (e: any) => { json.FadeOutTime = +e.target.value; commit(); } }))),
    table,
    h('div', { class: 'row wrap' },
      h('button', { class: 'btn small', onclick: () => { json.Parameters.push({ Id: m.params[0]?.id, Value: 0, Blend: 'Add' }); commit(); render(); } }, 'Add row'),
      h('button', { class: 'btn small danger', onclick: () => {
        m.expressionJson.delete(name); m.expressionMotion.delete(name);
        if (m.currentExpression === name) m.setExpression(null);
        dirty.expressions.delete(name); dirty.removed.add(name); updateChanges();
        editor.replaceChildren(); after(); buildMotionTab();
      } }, 'Delete expression'))));
}

// ---- Physics ----
let physicsTimer = 0;
function physicsChanged() {
  dirty.physics = true; updateChanges();
  clearTimeout(physicsTimer);
  physicsTimer = window.setTimeout(() => model?.applyPhysicsJson(), 120);
}
function num(obj: any, key: string, step = 0.01, label?: string) {
  const inp = h('input', { type: 'number', step, value: obj[key] ?? 0, oninput: () => { if (inp.value === '' || isNaN(+inp.value)) return; obj[key] = +inp.value; physicsChanged(); } });
  return label ? h('label', { class: 'field' }, label, inp) : inp;
}
function buildPhysicsTab() {
  const b = body('physics');
  b.replaceChildren();
  if (!model) return;
  const m = model;
  if (!m.physicsJson) { b.append(h('p', { class: 'status' }, 'This model has no physics3.json.')); return; }
  const pj = m.physicsJson;
  const pname = (id: string) => m.params.find((p) => p.id === id)?.name || id;

  // test sway
  let swayKind = '';
  const sway = (kind: string, id: string, amp: number, hz: number) => {
    const chips = b.querySelectorAll('.sway');
    if (swayKind === kind) { swayKind = ''; m.driver = null; chips.forEach((c) => c.classList.remove('on')); return; }
    const i = m.paramIndex(id);
    if (i < 0) { toast(`${id} not in this model`, true); return; }
    swayKind = kind;
    const t0 = m.time;
    m.driver = (mm) => mm.core.setParameterValueByIndex(i, amp * Math.sin((mm.time - t0) * Math.PI * 2 * hz));
    chips.forEach((c) => c.classList.toggle('on', (c as HTMLElement).dataset.k === kind));
  };
  const sb = (label: string, kind: string, id: string, amp: number) => h('button', { class: 'chip sway', 'data-k': kind, onclick: () => sway(kind, id, amp, +(hz.value)) }, label);
  const hz = h('input', { type: 'range', min: 0.2, max: 3, step: 0.1, value: 0.8 });
  b.append(h('h2', null, 'Shake test'), h('div', { class: 'chips' }, sb('Head X', 'x', 'ParamAngleX', 30), sb('Head Y', 'y', 'ParamAngleY', 30), sb('Head Z', 'z', 'ParamAngleZ', 30), sb('Body X', 'bx', 'ParamBodyAngleX', 10)),
    h('label', { class: 'field', style: 'margin-top:6px' }, 'Speed (tap the chip again to apply)', hz));

  const ef = (pj.Meta.EffectiveForces = pj.Meta.EffectiveForces || { Gravity: { X: 0, Y: -1 }, Wind: { X: 0, Y: 0 } });
  b.append(h('h2', null, 'Forces'), h('div', { class: 'grid2' }, num(ef.Gravity, 'X', 0.1, 'Gravity X'), num(ef.Gravity, 'Y', 0.1, 'Gravity Y'), num(ef.Wind, 'X', 0.1, 'Wind X'), num(ef.Wind, 'Y', 0.1, 'Wind Y')));

  const dict = pj.Meta.PhysicsDictionary || [];
  b.append(h('h2', null, `Groups (${pj.PhysicsSettings.length})`));
  pj.PhysicsSettings.forEach((s: any, si: number) => {
    const name = dict.find((d: any) => d.Id === s.Id)?.Name || s.Id;
    const det = h('details', { class: 'ps' });
    det.append(h('summary', null, h('span', null, name), h('small', null, `${s.Input.length} in · ${s.Output.length} out · ${s.Vertices.length} pts`)));
    const inner = h('div', { class: 'inner' });
    det.addEventListener('toggle', () => { if (det.open && !inner.childElementCount) fillSetting(inner, s); }, { once: false });
    det.append(inner);
    b.append(det);
  });
  function fillSetting(inner: HTMLElement, s: any) {
    const np = s.Normalization.Position, na = s.Normalization.Angle;
    inner.append(h('div', { class: 'muted' }, 'Normalization — position'), h('div', { class: 'grid3' }, num(np, 'Minimum', 0.5, 'Min'), num(np, 'Default', 0.5, 'Default'), num(np, 'Maximum', 0.5, 'Max')),
      h('div', { class: 'muted', style: 'margin-top:6px' }, 'Normalization — angle'), h('div', { class: 'grid3' }, num(na, 'Minimum', 0.5, 'Min'), num(na, 'Default', 0.5, 'Default'), num(na, 'Maximum', 0.5, 'Max')));
    const typeSel = (o: any) => h('select', { onchange: (e: any) => { o.Type = e.target.value; physicsChanged(); } }, ...['X', 'Y', 'Angle'].map((t) => h('option', { value: t, selected: o.Type === t }, t)));
    const refl = (o: any) => h('input', { type: 'checkbox', checked: !!o.Reflect, onchange: (e: any) => { o.Reflect = e.target.checked; physicsChanged(); } });
    const tin = h('table', { class: 'pt' }, h('tr', null, h('th', null, 'Input'), h('th', null, 'Weight'), h('th', null, 'Type'), h('th', null, 'Flip')));
    for (const i of s.Input) tin.append(h('tr', null, h('td', { class: 'id', title: i.Source.Id }, pname(i.Source.Id)), h('td', null, num(i, 'Weight', 1)), h('td', null, typeSel(i)), h('td', null, refl(i))));
    const tout = h('table', { class: 'pt' }, h('tr', null, h('th', null, 'Output'), h('th', null, 'Pt'), h('th', null, 'Scale'), h('th', null, 'Weight'), h('th', null, 'Flip')));
    for (const o of s.Output) tout.append(h('tr', null, h('td', { class: 'id', title: o.Destination.Id }, pname(o.Destination.Id)), h('td', null, num(o, 'VertexIndex', 1)), h('td', null, num(o, 'Scale', 0.1)), h('td', null, num(o, 'Weight', 1)), h('td', null, refl(o))));
    const tv = h('table', { class: 'pt' }, h('tr', null, h('th', null, '#'), h('th', null, 'Mobility'), h('th', null, 'Delay'), h('th', null, 'Accel'), h('th', null, 'Radius')));
    s.Vertices.forEach((v: any, k: number) => tv.append(h('tr', null, h('td', null, String(k)), h('td', null, num(v, 'Mobility', 0.01)), h('td', null, num(v, 'Delay', 0.01)), h('td', null, num(v, 'Acceleration', 0.1)), h('td', null, num(v, 'Radius', 1)))));
    inner.append(h('div', { class: 'muted', style: 'margin-top:10px' }, 'Inputs'), tin, h('div', { class: 'muted' }, 'Outputs'), tout, h('div', { class: 'muted' }, 'Pendulum points'), tv,
      h('p', { class: 'note' }, 'Mobility and Delay change how loose the swing feels. Acceleration changes how hard it reacts. Radius is the length between points.'));
  }
  b.append(h('div', { class: 'row wrap', style: 'margin-top:12px' },
    h('button', { class: 'btn', onclick: () => { m.physicsJson = JSON.parse(m.physicsOriginal!.replace(/^﻿/, '')); m.applyPhysicsJson(); dirty.physics = false; updateChanges(); buildPhysicsTab(); toast('Physics back to the original'); } }, 'Reset to original'),
    h('button', { class: 'btn', onclick: () => download(new Blob([JSON.stringify(m.physicsJson, null, '\t')], { type: 'application/json' }), baseName(m.physicsPath!)) }, 'Download physics3.json')));
}

// ---- Export ----
async function exportZip() {
  if (!model) return;
  const m = model;
  const enc = new TextEncoder();
  const files = new Map(m.store.files);
  const setting = JSON.parse(JSON.stringify(m.settingJson));
  setting.FileReferences = setting.FileReferences || {};
  if (m.physicsJson && dirty.physics) files.set(m.store.real(m.base + m.physicsPath) ?? normPath(m.base + m.physicsPath), enc.encode(JSON.stringify(m.physicsJson, null, '\t')));
  const exprs: { Name: string; File: string }[] = [];
  for (const [name, json] of m.expressionJson) {
    const file = m.expressionFile.get(name)!;
    exprs.push({ Name: name, File: file });
    if (dirty.expressions.has(name)) files.set(m.store.real(m.base + file) ?? normPath(m.base + file), enc.encode(JSON.stringify(json, null, '\t')));
  }
  if (exprs.length) setting.FileReferences.Expressions = exprs; else delete setting.FileReferences.Expressions;
  files.set(m.modelPath, enc.encode(JSON.stringify(setting, null, '\t')));
  const entries = [...files].map(([path, data]) => ({ path, data }));
  const blob = await writeZip(entries);
  const name = `${modelLabel}_rev.zip`;
  modal((close) => [h('h3', null, 'Revised model ready'), h('p', { class: 'muted' }, `${name} · ${(blob.size / 1048576).toFixed(1)} MB. Unchanged files are copied as they were.`),
    h('div', { class: 'row wrap' }, h('button', { class: 'btn primary', onclick: () => { download(blob, name); close(); } }, 'Download'), h('button', { class: 'btn', onclick: () => { share(blob, name); close(); } }, 'Share'), h('button', { class: 'btn', onclick: close }, 'Close'))]);
}
$('#btnExport').onclick = exportZip;

// ---- Record ----
const rec = { aspect: 'canvas', size: 720, fps: 24, bg: 'transparent', color: '#ffffff', source: '__current', duration: 3, warm: 1, gifDither: true, webpQ: 0.9 };
const ASPECTS: Record<string, number | null> = { canvas: null, '1:1': 1, '9:16': 9 / 16, '16:9': 16 / 9, '4:5': 4 / 5 };
function frameRect() {
  // in canvas pixels
  const W = canvas.width, H = canvas.height;
  const a = ASPECTS[rec.aspect] ?? W / H;
  let w = W * 0.9, hh = w / a;
  if (hh > H * 0.9) { hh = H * 0.9; w = hh * a; }
  return { x: (W - w) / 2, y: (H - hh) / 2, w, h: hh };
}
function outSize() {
  const r = frameRect();
  const long = rec.size;
  let w: number, hh: number;
  if (r.w >= r.h) { w = long; hh = Math.round((long * r.h) / r.w); } else { hh = long; w = Math.round((long * r.w) / r.h); }
  return { w: w & ~1, h: hh & ~1 };
}
function updateFrameOverlay() {
  const f = $('#frame');
  const show = activeTab === 'record' && !!model;
  f.hidden = !show;
  if (!show || !canvas.width) return;
  const r = frameRect(), k = stage.clientWidth / canvas.width;
  Object.assign(f.style, { left: `${r.x * k}px`, top: `${r.y * k}px`, width: `${r.w * k}px`, height: `${r.h * k}px` });
  const o = outSize();
  $('#frameLabel').textContent = `${o.w} × ${o.h}`;
}

class LiveRec {
  out: HTMLCanvasElement; ctx: CanvasRenderingContext2D; rec: MediaRecorder; chunks: Blob[] = []; mime: string; started = performance.now();
  constructor() {
    const o = outSize();
    this.out = h('canvas', { width: o.w, height: o.h });
    this.ctx = this.out.getContext('2d')!;
    const types = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
    this.mime = types.find((t) => (window as any).MediaRecorder?.isTypeSupported?.(t)) || '';
    const stream = (this.out as any).captureStream(rec.fps) as MediaStream;
    this.rec = new MediaRecorder(stream, { mimeType: this.mime || undefined, videoBitsPerSecond: Math.round(o.w * o.h * rec.fps * 0.25) });
    this.rec.ondataavailable = (e) => e.data.size && this.chunks.push(e.data);
    this.rec.start(500);
  }
  capture(_now: number) {
    const r = frameRect();
    this.ctx.fillStyle = rec.color;
    this.ctx.fillRect(0, 0, this.out.width, this.out.height);
    if (rec.bg === 'media') drawBg(this.ctx, r, this.out.width, this.out.height);
    this.ctx.drawImage(canvas, r.x, r.y, r.w, r.h, 0, 0, this.out.width, this.out.height);
  }
  stop(): Promise<Blob> {
    return new Promise((res) => { this.rec.onstop = () => res(new Blob(this.chunks, { type: this.mime.split(';')[0] || 'video/webm' })); this.rec.stop(); });
  }
}

let cancelRender = false;
function buildRecordTab() {
  const b = body('record');
  b.replaceChildren();
  if (!model) return;
  const m = model;
  const chipSet = (opts: [string, string][], key: 'aspect' | 'bg', after?: () => void) => {
    const wrap = h('div', { class: 'chips' });
    for (const [label, val] of opts) {
      const c = h('button', { class: 'chip' + ((rec as any)[key] === val ? ' on' : '') }, label);
      c.onclick = () => { (rec as any)[key] = val; wrap.querySelectorAll('.chip').forEach((x) => x.classList.toggle('on', x === c)); updateFrameOverlay(); after?.(); };
      wrap.append(c);
    }
    return wrap;
  };
  const sel = (key: 'size' | 'fps', vals: number[], suffix: string) => h('select', { onchange: (e: any) => { (rec as any)[key] = +e.target.value; updateFrameOverlay(); } }, ...vals.map((v) => h('option', { value: v, selected: (rec as any)[key] === v }, `${v}${suffix}`)));
  b.append(h('h2', null, 'Frame'), chipSet([['Screen', 'canvas'], ['1:1', '1:1'], ['9:16', '9:16'], ['16:9', '16:9'], ['4:5', '4:5']], 'aspect'),
    h('p', { class: 'note' }, 'Move and zoom the model inside the yellow frame: two fingers (or right-click drag) to move, pinch or wheel to zoom.'),
    h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'Long edge', sel('size', [360, 480, 720, 1080], ' px')), h('label', { class: 'field' }, 'Frame rate', sel('fps', [12, 15, 24, 30, 60], ' fps'))));
  const color = h('input', { type: 'color', value: rec.color, oninput: (e: any) => (rec.color = e.target.value) });
  const bgOpts: [string, string][] = [['Transparent', 'transparent'], ['Colour', 'color']];
  if (bgMedia) bgOpts.push(['Stage picture / video', 'media']);
  b.append(h('h2', null, 'Background'), h('div', { class: 'row wrap' }, chipSet(bgOpts, 'bg'), color),
    h('p', { class: 'note' }, bgMedia ? 'Stage picture / video records your background with the model (a video or GIF plays along in time).' : 'Add your own picture, GIF or video in Model → Stage background to record it behind the model.'),
    h('p', { class: 'note' }, 'GIF and WebP keep transparency. MP4 cannot, so it uses the colour. In GIF, soft edges are blended onto the colour.'));

  // clip
  const srcSel = h('select', { onchange: () => { rec.source = srcSel.value; const info = m.motionList.find((x) => x.key === rec.source); if (info) { rec.duration = +info.duration.toFixed(2); dur.value = String(rec.duration); } } },
    h('option', { value: '__current' }, 'What is on screen now (idle, blink, breath, physics)'),
    ...m.motionList.map((x) => h('option', { value: x.key, selected: rec.source === x.key }, `${x.group} · ${baseName(x.file).replace(/\.motion3\.json$/i, '')}`)));
  const dur = h('input', { type: 'number', min: 0.2, max: 60, step: 0.1, value: rec.duration, oninput: () => (rec.duration = +dur.value || 1) });
  const warm = h('input', { type: 'number', min: 0, max: 10, step: 0.5, value: rec.warm, oninput: () => (rec.warm = +warm.value || 0) });
  b.append(h('h2', null, 'Clip'), srcSel, h('div', { class: 'grid2', style: 'margin-top:6px' }, h('label', { class: 'field' }, 'Length (s)', dur), h('label', { class: 'field' }, 'Settle physics first (s)', warm)),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: rec.gifDither, onchange: (e: any) => (rec.gifDither = e.target.checked) }), 'GIF: light dithering (smoother gradients)'));

  const prog = h('div', { class: 'progress' }, h('i'));
  const status = h('div', { class: 'status' });
  const result = h('div', { class: 'result' });
  const go = (fmtName: 'gif' | 'webp' | 'mp4') => renderClip(fmtName, prog, status, result);
  const webpOk = canEncodeWebP(), mp4Ok = canEncodeMp4();
  b.append(h('div', { class: 'row wrap', style: 'margin-top:10px' },
    h('button', { class: 'btn primary', onclick: () => go('gif') }, 'Render GIF'),
    h('button', { class: 'btn primary', disabled: !webpOk, title: webpOk ? '' : 'This browser cannot write WebP (Safari). Use Chrome.', onclick: () => go('webp') }, 'Render WebP'),
    h('button', { class: 'btn primary', onclick: () => go('mp4') }, 'Render MP4')),
  h('div', { style: 'margin-top:10px' }, prog), status, result);
  if (!mp4Ok) status.textContent = 'This browser has no video encoder; MP4 falls back to real-time recording (WebM on some browsers).';

  const liveBtn = h('button', { class: 'btn' }, 'Start live recording');
  liveBtn.onclick = async () => {
    if (!live) {
      if (!(window as any).MediaRecorder) { toast('Live recording is not supported here', true); return; }
      live = new LiveRec(); liveBtn.textContent = 'Stop and save'; liveBtn.classList.add('danger');
      toast('Recording… use tracking, drag or play motions');
    } else {
      const blob = await live.stop(); live = null; liveBtn.textContent = 'Start live recording'; liveBtn.classList.remove('danger');
      showResult(result, blob, blob.type.includes('mp4') ? 'mp4' : 'webm');
    }
  };
  b.append(h('h2', null, 'Live recording'), h('p', { class: 'note' }, 'Records in real time while you track your face, drag, or tap motions. Saves MP4 when the browser allows, otherwise WebM.'), liveBtn);
}

function showResult(wrap: HTMLElement, blob: Blob, ext: string) {
  const name = `${modelLabel || 'clip'}_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${ext}`;
  const url = URL.createObjectURL(blob);
  const media = ext === 'mp4' || ext === 'webm' ? h('video', { src: url, controls: true, loop: true, autoplay: true, muted: true, playsInline: true }) : h('img', { src: url, alt: 'Rendered clip' });
  const big = blob.size > 8 * 1048576;
  wrap.replaceChildren(media, h('div', { class: 'status' }, `${name} · ${(blob.size / 1048576).toFixed(2)} MB${big ? ' — over 8 MB (VGen limit): try a smaller size, lower fps or a shorter clip' : ''}`),
    h('div', { class: 'row wrap' }, h('button', { class: 'btn primary', onclick: () => download(blob, name) }, 'Download'), h('button', { class: 'btn', onclick: () => share(blob, name) }, 'Share')));
}

async function renderClip(kind: 'gif' | 'webp' | 'mp4', prog: HTMLElement, status: HTMLElement, result: HTMLElement) {
  if (!model || paused) return;
  const m = model;
  const fps = rec.fps, dt = 1 / fps;
  const info = m.motionList.find((x) => x.key === rec.source) || null;
  const duration = Math.max(0.1, rec.duration);
  const n = Math.max(1, Math.round(duration * fps));
  const { w: ow, h: oh } = outSize();
  const transparent = rec.bg === 'transparent' && kind !== 'mp4';
  const useMedia = rec.bg === 'media' && !!bgMedia;
  const bgVideo = useMedia && bgMedia!.el instanceof HTMLVideoElement ? (bgMedia!.el as HTMLVideoElement) : null;
  const bgStart = bgVideo ? bgVideo.currentTime : 0;
  bgVideo?.pause();
  if (kind === 'gif' && ow * oh * n * 4 > 700 * 1048576) { toast('Too long for GIF at this size. Lower the size, fps or length.', true); return; }
  const out = h('canvas', { width: ow, height: oh });
  const ctx = out.getContext('2d', { willReadFrequently: kind === 'gif' })!;
  const bar = prog.firstElementChild as HTMLElement;
  cancelRender = false;
  paused = true;
  const cancelBtn = h('button', { class: 'btn small', onclick: () => (cancelRender = true) }, 'Cancel');
  status.replaceChildren('Rendering… ', cancelBtn);
  const savedLook = m.useLook; m.setLookTarget(0, 0);
  const savedLoop = m.loopMotion;
  try {
    let mp4: Mp4Writer | null = null;
    let fallbackFrames: ImageBitmap[] | null = null;
    if (kind === 'mp4') {
      if (canEncodeMp4()) mp4 = await Mp4Writer.create(ow, oh, fps, Math.round(Math.min(12e6, ow * oh * fps * 0.18)));
      else fallbackFrames = [];
    }
    const webp = kind === 'webp' ? new WebPAnimator(ow, oh) : null;
    const gifFrames: Uint8ClampedArray[] = [];

    // settle physics before capturing
    if (info) { m.loopMotion = false; m.playMotion(null); }
    const warmSteps = Math.round(rec.warm * fps);
    for (let i = 0; i < warmSteps; i++) m.update(dt);
    if (info) m.playMotion(info);

    const rect = frameRect();
    for (let i = 0; i < n; i++) {
      if (cancelRender) throw new Error('cancelled');
      if (bgVideo && bgVideo.duration) await seekVideo(bgVideo, (bgStart + i / fps) % bgVideo.duration);
      m.update(dt);
      drawFrame();
      ctx.clearRect(0, 0, ow, oh);
      if (!transparent) { ctx.fillStyle = rec.color; ctx.fillRect(0, 0, ow, oh); }
      if (useMedia) drawBg(ctx, rect, ow, oh, (i * 1000) / fps);
      ctx.drawImage(canvas, rect.x, rect.y, rect.w, rect.h, 0, 0, ow, oh);
      if (kind === 'gif') gifFrames.push(ctx.getImageData(0, 0, ow, oh).data);
      else if (webp) {
        const blob = await new Promise<Blob | null>((r) => out.toBlob(r, 'image/webp', rec.webpQ));
        if (!blob) throw new Error('WebP encoding failed');
        webp.addFrame(new Uint8Array(await blob.arrayBuffer()), 1000 / fps);
      } else if (mp4) await mp4.addFrame(out);
      else if (fallbackFrames) fallbackFrames.push(await createImageBitmap(out));
      bar.style.width = `${((i + 1) / n) * (kind === 'gif' ? 60 : 95)}%`;
      if (i % 2 === 0) await sleep();
    }

    let blob: Blob, ext: string = kind;
    if (kind === 'gif') {
      status.firstChild!.textContent = 'Building GIF palette… ';
      await sleep(10);
      const [r, g, bb] = [1, 3, 5].map((k) => parseInt(rec.color.slice(k, k + 2), 16)) as [number, number, number];
      const enc = new GifEncoder({ width: ow, height: oh, transparent, matte: [r, g, bb], dither: rec.gifDither, loop: 0 });
      const step = Math.max(1, Math.floor(gifFrames.length / 12));
      enc.buildPalette(gifFrames.filter((_, k) => k % step === 0));
      for (let i = 0; i < gifFrames.length; i++) {
        if (cancelRender) throw new Error('cancelled');
        enc.addFrame(gifFrames[i], 1000 / fps);
        bar.style.width = `${60 + ((i + 1) / gifFrames.length) * 40}%`;
        if (i % 3 === 0) await sleep();
      }
      blob = enc.finish();
    } else if (webp) blob = webp.finish();
    else if (mp4) blob = await mp4.finish();
    else {
      // real-time fallback through MediaRecorder
      const stream = (out as any).captureStream(fps) as MediaStream;
      const mime = ['video/mp4', 'video/webm;codecs=vp9', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t)) || '';
      const mr = new MediaRecorder(stream, { mimeType: mime || undefined });
      const chunks: Blob[] = [];
      mr.ondataavailable = (e) => chunks.push(e.data);
      const done = new Promise<void>((r) => (mr.onstop = () => r()));
      mr.start();
      for (const f of fallbackFrames!) { ctx.drawImage(f, 0, 0); await sleep(1000 / fps); }
      mr.stop(); await done;
      blob = new Blob(chunks, { type: mime.split(';')[0] || 'video/webm' });
      ext = blob.type.includes('mp4') ? 'mp4' : 'webm';
    }
    bar.style.width = '100%';
    status.textContent = `Done: ${n} frames at ${fps} fps, ${ow} × ${oh}.`;
    showResult(result, blob, ext);
  } catch (e: any) {
    status.textContent = e.message === 'cancelled' ? 'Cancelled.' : `Failed: ${e.message || e}`;
    bar.style.width = '0';
  } finally {
    m.useLook = savedLook; m.loopMotion = savedLoop;
    bgVideo?.play().catch(() => {});
    paused = false; last = performance.now();
  }
}

// ---- Track ----
let trackTimer = 0;
function saveMapping() { if (model) saved.set(`map2:${modelLabel}`, tracker.rows); }
function teachBtn(key: 'puff' | 'tongue', label: string, hint: string) {
  const b = h('button', { class: 'btn' }, label);
  b.onclick = async () => {
    if (!tracker.running || !tracker.faceFound) { toast('Start the camera and keep your face in view first'); return; }
    b.disabled = true; b.textContent = hint; toast(hint);
    const gain = await tracker.teach(key);
    b.disabled = false; b.textContent = label;
    saved.set('track', tracker.settings);
    toast(gain > 0 ? 'Learned. Watch the meter: it should fill when you do it.' : 'Nothing changed on camera. Add light on your mouth/cheeks and try again, closer to the camera.', !(gain > 0));
  };
  return b;
}
function buildTrackTab() {
  const b = body('track');
  b.replaceChildren();
  const s = tracker.settings;
  const dot = h('span', { class: 'dot' + (tracker.running ? (tracker.faceFound ? ' ok' : ' bad') : '') });
  const state = h('span', null, tracker.running ? 'Tracking' : 'Camera off');
  const btn = h('button', { class: 'btn primary' }, tracker.running && tracker.source === 'camera' ? 'Stop camera' : 'Start camera');
  btn.onclick = async () => {
    if (tracker.source === 'ifm') { tracker.disconnectIfm(); tracker.source = 'camera'; }
    if (tracker.running) { tracker.stop(); if (model) model.tracking = null; btn.textContent = 'Start camera'; state.textContent = 'Camera off'; return; }
    btn.disabled = true;
    try { await tracker.start((t) => (state.textContent = t)); btn.textContent = 'Stop camera'; setTimeout(() => tracker.calibrate(), 1500); }
    catch (e: any) { state.textContent = `Could not start: ${e.message || e}`; }
    btn.disabled = false;
  };
  const chk = (label: string, key: keyof typeof s) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!s[key], onchange: (e: any) => { (s as any)[key] = e.target.checked; saved.set('track', s); } }), label);
  const meter = (label: string) => { const i = h('i'); return { el: h('div', { class: 'meter' }, h('span', null, label), h('div', { class: 'progress' }, i)), i }; };
  const mEL = meter('Eye L'), mER = meter('Eye R'), mMo = meter('Mouth'), mPuff = meter('Cheek puff'), mTon = meter('Tongue out');
  // ---- source: this device's camera, or iFacialMocap through the bridge ----
  const ifm = saved.get('ifm', { addr: '127.0.0.1:8766', ip: '' });
  const srcChips = h('div', { class: 'chips' });
  const camBox = h('div'), ifmBox = h('div');
  const setSource = (src: 'camera' | 'ifm') => {
    srcChips.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', (c as HTMLElement).dataset.src === src));
    camBox.hidden = src !== 'camera'; ifmBox.hidden = src !== 'ifm';
  };
  for (const [label, src] of [['This camera', 'camera'], ['iFacialMocap', 'ifm']] as const) {
    srcChips.append(h('button', { class: 'chip', 'data-src': src, onclick: () => setSource(src) }, label));
  }
  const ipIn = h('input', { type: 'text', inputMode: 'decimal', placeholder: 'e.g. 192.168.43.120', value: ifm.ip });
  const addrIn = h('input', { type: 'text', value: ifm.addr });
  const ifmState = h('div', { class: 'status' }, tracker.ifmInfo.connected ? 'Bridge connected' : 'Not connected');
  const ifmBtn = h('button', { class: 'btn primary' }, tracker.ifmInfo.connected ? 'Disconnect' : 'Connect');
  ifmBtn.onclick = () => {
    if (tracker.ifmInfo.connected) { tracker.disconnectIfm(); if (model) model.tracking = null; ifmBtn.textContent = 'Connect'; ifmState.textContent = 'Not connected'; return; }
    if (tracker.source === 'camera' && tracker.running) { tracker.stop(); btn.textContent = 'Start camera'; }
    const conf = { addr: addrIn.value.trim() || '127.0.0.1:8766', ip: ipIn.value.trim() };
    saved.set('ifm', conf);
    tracker.connectIfm(conf.addr, conf.ip, (t) => { ifmState.textContent = t; ifmBtn.textContent = tracker.ifmInfo.connected ? 'Disconnect' : 'Connect'; });
    setTimeout(() => tracker.calibrate(), 2500);
  };
  const bridgeUrl = new URL('bridge/rigdesk_bridge.py', location.href).href;
  ifmBox.append(
    h('p', { class: 'note' }, 'Use the iPad (Face ID) as the camera: full ARKit tracking with tongue and cheek puff. Rig Desk runs here on the phone.'),
    h('div', { class: 'grid2' }, h('label', { class: 'field' }, 'iPad IP (shown in iFacialMocap)', ipIn), h('label', { class: 'field' }, 'Bridge address', addrIn)),
    h('div', { class: 'row wrap', style: 'margin-top:8px' }, ifmBtn, h('button', { class: 'btn', onclick: () => { tracker.calibrate(); toast('Neutral set'); } }, 'Set neutral')),
    ifmState,
    h('details', { class: 'ps', open: !tracker.ifmInfo.connected }, h('summary', null, 'First-time setup (Android)'),
      h('ol', { class: 'inner guide' },
        h('li', null, 'Install Termux from F-Droid or Google Play.'),
        h('li', null, 'In Termux, run once: pkg install python curl'),
        h('li', null, 'Download the bridge: curl -O ' + bridgeUrl),
        h('li', null, 'Start it: python rigdesk_bridge.py (keep Termux running; in its notification, tap "Acquire wakelock").'),
        h('li', null, 'Turn on the phone hotspot and join it with the iPad. Open iFacialMocap on the iPad and note the IP it shows.'),
        h('li', null, 'Back here: type that IP, tap Connect. If Chrome asks to allow access to devices on your network, allow it.'),
        h('li', null, 'Next time: open Termux, run python rigdesk_bridge.py, then Connect.'))));
  setSource(tracker.source);
  const meters = h('div', { class: 'meters', style: 'margin-top:10px' }, mEL.el, mER.el, mMo.el, mPuff.el, mTon.el);
  b.append(h('div', { class: 'row' }, h('strong', { class: 'grow' }, 'Tracking source'), srcChips), ifmBox, camBox, meters);
  camBox.append(h('div', { class: 'row', style: 'margin-top:8px' }, dot, state), h('div', { style: 'margin:10px 0 6px' }, tracker.wrap),
    h('div', { class: 'row wrap', style: 'margin-top:8px' }, btn,
      h('button', { class: 'btn', onclick: () => { tracker.calibrate(); toast('Neutral set: head, gaze and relaxed face. Blink a few times so the eyes learn your range.'); } }, 'Set neutral'),
      h('button', { class: 'btn', onclick: async (e: any) => {
        if (!tracker.running) { toast('Start the camera first'); return; }
        e.target.disabled = true;
        try { await tracker.reset(); setTimeout(() => tracker.calibrate(), 1200); toast('Tracker reset. Look at the camera with a relaxed face.'); }
        catch (err: any) { toast(`Reset failed: ${err.message || err}`, true); }
        e.target.disabled = false;
      } }, 'Reset tracker')),
    h('p', { class: 'note' }, 'Runs on this tablet; video is not uploaded. Yellow = eyes, green = mouth, red = pupils. Set neutral: look at the camera with a relaxed face and tap it. If the lines slide off your face, tap Reset tracker.'),
    h('h2', null, 'Cheek puff and tongue'),
    h('p', { class: 'note' }, 'The face tracker cannot see these well, so Rig Desk measures them itself. Teach it once: tap a button, then hold the pose for 2–3 seconds while looking at the camera.'),
    h('div', { class: 'row wrap' }, teachBtn('puff', 'Teach cheek puff', 'Puff your cheeks and hold…'), teachBtn('tongue', 'Teach tongue out', 'Stick your tongue out and hold…')),
    h('h2', null, 'Camera'), chk('Zoom the preview to my face', 'focus'));
  b.append(h('h2', null, 'Eyes'),
    chk('Eyes always look at the camera (lock gaze)', 'lockGaze'),
    h('label', { class: 'field' }, 'Eye contact when the head turns (0 = eyes stay centred, 1 = eyes turn fully back to the camera)', h('input', { type: 'range', min: 0, max: 1, step: 0.05, value: s.eyeContact, oninput: (e: any) => (s.eyeContact = +e.target.value) })),
    h('h2', null, 'Direction'), chk('Mirror (like VTube Studio)', 'mirror'), chk('Link eyes (blink together unless one is clearly shut)', 'linkEyes'), chk('Swap eyes', 'swapEyes'),
    h('div', { class: 'chips' }, chk('Flip turn (X)', 'flipX'), chk('Flip nod (Y)', 'flipY'), chk('Flip tilt (Z)', 'flipZ')),
    h('label', { class: 'field', style: 'margin-top:6px' }, 'Smoothing', h('input', { type: 'range', min: 0, max: 0.9, step: 0.05, value: s.smooth, oninput: (e: any) => (s.smooth = +e.target.value) })));

  // mapping table
  const list = h('div');
  const bars: { r: MapRow; i: HTMLElement; v: HTMLElement }[] = [];
  const renderRows = () => {
    list.replaceChildren(); bars.length = 0;
    if (!model) { list.append(h('p', { class: 'status' }, 'Open a model to set up the mapping.')); return; }
    tracker.rows.forEach((r, k) => {
      const inSel = h('select', { onchange: () => { r.input = inSel.value; [r.inMin, r.inMax] = inputRange(r.input); renderRows(); saveMapping(); } },
        h('optgroup', { label: 'Tracking inputs' }, ...INPUTS.map(([n, , , d]) => h('option', { value: n, selected: r.input === n }, `${n} · ${d}`))),
        h('optgroup', { label: 'Raw face blendshapes' }, ...BLENDSHAPES.map((n) => h('option', { value: 'bs:' + n, selected: r.input === 'bs:' + n }, n))));
      const outSel = h('select', { onchange: () => { r.param = outSel.value; const p = model!.params.find((x) => x.id === r.param); if (p) { r.outMin = p.min; r.outMax = p.max; } renderRows(); saveMapping(); } },
        ...model!.params.map((p) => h('option', { value: p.id, selected: p.id === r.param }, p.name === p.id ? p.id : `${p.name} (${p.id})`)));
      const n = (key: 'inMin' | 'inMax' | 'outMin' | 'outMax') => h('input', { type: 'number', step: 0.1, value: r[key], oninput: (e: any) => { if (e.target.value !== '' && !isNaN(+e.target.value)) { r[key] = +e.target.value; saveMapping(); } } });
      const i = h('i'), v = h('span', { class: 'mono' }, '');
      bars.push({ r, i, v });
      list.append(h('div', { class: 'maprow' },
        h('div', { class: 'row' }, inSel, h('span', { class: 'arrow' }, '→'), outSel, h('button', { class: 'btn small danger', title: 'Remove', onclick: () => { tracker.rows.splice(k, 1); renderRows(); saveMapping(); } }, '✕')),
        h('div', { class: 'grid4' }, h('label', { class: 'field' }, 'In min', n('inMin')), h('label', { class: 'field' }, 'In max', n('inMax')), h('label', { class: 'field' }, 'Out min', n('outMin')), h('label', { class: 'field' }, 'Out max', n('outMax'))),
        h('div', { class: 'row' }, h('div', { class: 'progress grow' }, i), v)));
    });
  };
  renderRows();
  b.append(h('h2', null, 'Mapping (VTube Studio + VBridger style)'),
    h('p', { class: 'note' }, 'Each row: a camera input drives one model parameter. Swap Out min and max to flip a movement. Narrow In min/max to make it react sooner. Saved for this model on this device.'),
    h('div', { class: 'row wrap' },
      h('button', { class: 'btn small', onclick: () => { if (!model) return; const p = model.params[0]; tracker.rows.push({ input: 'MouthOpen', param: p.id, inMin: 0, inMax: 1, outMin: p.min, outMax: p.max }); renderRows(); saveMapping(); } }, 'Add mapping'),
      h('button', { class: 'btn small', onclick: () => { if (!model) return; tracker.rows = autoMapping(model); renderRows(); saveMapping(); toast(`Auto-mapped ${tracker.rows.length} parameters`); } }, 'Auto-map again')),
    list);

  clearInterval(trackTimer);
  trackTimer = window.setInterval(() => {
    if (activeTab !== 'track') return;
    dot.className = 'dot' + (tracker.running ? (tracker.faceFound ? ' ok' : ' bad') : '');
    if (tracker.source === 'ifm' && tracker.ifmInfo.connected) ifmState.textContent = tracker.ifmInfo.rate ? `Receiving iFacialMocap: ${tracker.ifmInfo.rate} frames/s` : `Bridge connected, waiting for iFacialMocap…${tracker.ifmInfo.ips.length ? ' (this phone: ' + tracker.ifmInfo.ips.join(', ') + ')' : ''}`;
    const inp = tracker.inputs;
    mPuff.i.style.width = `${(inp.CheekPuff ?? 0) * 100}%`; mTon.i.style.width = `${(inp.TongueOut ?? 0) * 100}%`;
    mEL.i.style.width = `${(inp.EyeOpenLeft ?? 0) * 100}%`; mER.i.style.width = `${(inp.EyeOpenRight ?? 0) * 100}%`; mMo.i.style.width = `${(inp.MouthOpen ?? 0) * 100}%`;
    for (const { r, i, v } of bars) {
      const out = tracker.outputs.get(r.param);
      if (out === undefined) { v.textContent = '–'; i.style.width = '0'; continue; }
      const lo = Math.min(r.outMin, r.outMax), hi = Math.max(r.outMin, r.outMax);
      i.style.width = `${hi > lo ? ((out - lo) / (hi - lo)) * 100 : 0}%`;
      v.textContent = fmt(out);
    }
  }, 120);
}

installTips(document.body);
buildAll();
renderRecent();
(window as any).__rigdesk = { get model() { return model; }, readJson, tracker };
