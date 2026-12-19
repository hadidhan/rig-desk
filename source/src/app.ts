import { CubismFramework, LogLevel, Option } from '@framework/live2dcubismframework';
import { CubismMatrix44 } from '@framework/math/cubismmatrix44';
import { DeskModel, PartAdj, FileStore, normPath, readJson } from './model';
import { readZip, writeZip, ZipEntry } from './zip';
import { GifEncoder } from './gif';
import { WebPAnimator, canEncodeWebP } from './webp';
import { Mp4Writer, canEncodeMp4 } from './mp4';
import { FaceTracker, INPUTS, BLENDSHAPES, autoMapping, inputRange, MapRow } from './tracking';
import { listRecent, getRecent, saveRecent, deleteRecent, saveAsset, getAsset } from './store';
import { SceneObj, sceneMatrix, makePin, followPin, hitsModel } from './scene';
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
// other models on the stage (items and collab models) and where the main model stands
let scene: SceneObj[] = [];
const mainT = { x: 0, y: 0, s: 1, rot: 0, flip: false };
let editObj: SceneObj | null = null;   // item being moved on the stage
const tOf = (m: DeskModel) => (m === model ? sceneMatrix(mainT) : sceneMatrix(scene.find((o) => o.m === m) || mainT));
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
new ResizeObserver(() => { resize(); applyBgT(); }).observe(stage);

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
  const P = projection(), vp = [0, 0, canvas.width, canvas.height];
  const drawWith = (m: DeskModel, T: CubismMatrix44) => { const q = P.clone(); q.multiplyByMatrix(T); m.draw(q, fbo, vp); };
  for (const o of scene) if (!o.front) drawWith(o.m, sceneMatrix(o));
  drawWith(model, sceneMatrix(mainT));
  for (const o of scene) if (o.front) drawWith(o.m, sceneMatrix(o));
}
/** advance every model one step; pinned items then follow their host */
function stepAll(dt: number) {
  model?.update(dt);
  for (const o of scene) o.m.update(dt);
  for (const o of scene) if (o.pin && (o.pin.host === model || scene.some((x) => x.m === o.pin!.host))) followPin(o, tOf(o.pin.host));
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
    stepAll(dt);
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
  const lx = (p.x / r.width) * 2 - 1, ly = 1 - (p.y / r.height) * 2;
  model?.setLookTarget(lx, ly);
  for (const o of scene) if (o.kind === 'model') o.m.setLookTarget(lx, ly);
}
/** stage pixel -> scene point */
function toScenePt(p: { x: number; y: number }) {
  const W = stage.clientWidth, H = stage.clientHeight;
  const vx = ((2 * p.x) / W - 1) * (W / H), vy = 1 - (2 * p.y) / H;
  return { x: (vx - view.tx) / view.z, y: (vy - view.ty) / view.z };
}
/** the scene object under a stage point (front first) */
function pickObj(p: { x: number; y: number }): SceneObj | null {
  const q = toScenePt(p);
  const order = [...scene.filter((o) => o.front).reverse(), ...scene.filter((o) => !o.front).reverse()];
  for (const o of order) if (hitsModel(o.m, sceneMatrix(o), q.x, q.y)) return o;
  return null;
}
let objDrag: { o: SceneObj; start: { x: number; y: number }; x0: number; y0: number } | null = null;
let objPinch: { d: number; a: number; s0: number; r0: number } | null = null;
stage.addEventListener('pointerdown', (e) => {
  if ((e.target as HTMLElement).closest('.hud, #empty, #togglePop, button, input, select, textarea, label, a')) return;
  stage.setPointerCapture(e.pointerId);
  const p = local(e);
  pts.set(e.pointerId, p);
  if (pts.size === 1 && (editObj || activeTab === 'assets') && e.button === 0) {
    const hit = pickObj(p);
    if (hit) setEditObj(hit);
    if (editObj && (hit === editObj || !hit)) {
      objDrag = { o: editObj, start: toScenePt(p), x0: editObj.x, y0: editObj.y };
      tapStart = p; moved = false;
      return;
    }
  }
  if (pts.size === 2 && objDrag) {
    const [a, b] = [...pts.values()];
    objPinch = { d: Math.hypot(a.x - b.x, a.y - b.y), a: Math.atan2(b.y - a.y, b.x - a.x), s0: objDrag.o.s, r0: objDrag.o.rot };
    return;
  }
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
  if (objDrag) {
    const o = objDrag.o;
    if (pts.size === 2 && objPinch) {
      const [a, b] = [...pts.values()];
      o.s = Math.max(0.02, objPinch.s0 * (Math.hypot(a.x - b.x, a.y - b.y) / Math.max(1, objPinch.d)));
      o.rot = objPinch.r0 - (Math.atan2(b.y - a.y, b.x - a.x) - objPinch.a);
    } else if (pts.size === 1) {
      const q = toScenePt(p);
      o.x = objDrag.x0 + q.x - objDrag.start.x; o.y = objDrag.y0 + q.y - objDrag.start.y;
    }
    if (o.pin) o.pin = null, (o as any).repin = true; // re-pinned where it is dropped
    syncObjInputs();
    return;
  }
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
  if (objDrag && !pts.size) {
    const o = objDrag.o;
    objDrag = null; objPinch = null;
    if ((o as any).repin && model) { o.pin = makePin(o, model, sceneMatrix(mainT)); delete (o as any).repin; }
    saveScene(); buildAssetsTab();
    return;
  }
  if (objDrag && pts.size < 2) objPinch = null;
  if (pts.size < 2) pinch = null;
  if (!pts.size) { model?.setLookTarget(0, 0); wasPinch = false; if (moved) lastTap = 0; }
};
stage.addEventListener('pointerup', up);
stage.addEventListener('pointercancel', up);
stage.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (editObj) { // wheel resizes the item being edited (Shift+wheel turns it)
    if (e.shiftKey) editObj.rot -= e.deltaY * 0.002; else editObj.s = Math.max(0.02, editObj.s * Math.exp(-e.deltaY * 0.0015));
    if (editObj.pin && model) editObj.pin = makePin(editObj, model, sceneMatrix(mainT));
    syncObjInputs(); saveSceneSoon(); return;
  }
  const p = local(e as any); zoomAt(p.x, p.y, Math.exp(-e.deltaY * 0.0015));
}, { passive: false });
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
/** background size, rotation and position (move is a fraction of the stage, so it keeps its place when the stage resizes) */
const bgT = { scale: 1, rot: 0, x: 0, y: 0 };
function applyBgT() {
  const el = bgMedia?.el as HTMLImageElement | HTMLVideoElement | undefined;
  if (!el) return;
  // the whole picture, sized to fill (or fit) the stage, then moved / rotated / sized; recordings draw the same
  const bw = el instanceof HTMLVideoElement ? el.videoWidth : el.naturalWidth;
  const bh = el instanceof HTMLVideoElement ? el.videoHeight : el.naturalHeight;
  if (!bw || !bh) { if (el instanceof HTMLVideoElement) el.addEventListener('loadedmetadata', applyBgT, { once: true }); else el.addEventListener('load', applyBgT, { once: true }); return; }
  const W = stage.clientWidth, H = stage.clientHeight;
  const sc = bgFit === 'cover' ? Math.max(W / bw, H / bh) : Math.min(W / bw, H / bh);
  el.style.width = `${bw * sc}px`; el.style.height = `${bh * sc}px`;
  el.style.transform = `translate(-50%, -50%) translate(${bgT.x * W}px, ${bgT.y * H}px) rotate(${bgT.rot}deg) scale(${bgT.scale})`;
}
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
    applyBgT();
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
  let src: CanvasImageSource = el;
  if (bgMedia.frames && tMs !== undefined && bgMedia.dur) {
    const t = tMs % bgMedia.dur;
    let f = bgMedia.frames[0];
    for (const fr of bgMedia.frames) { if (fr.t <= t) f = fr; else break; }
    src = f.bmp;
  }
  // stage (css px) -> output pixels, then the same move / rotate / size as on screen
  const f = ow / (rect.w * k), fy = oh / (rect.h * k);
  ctx.save();
  ctx.beginPath(); ctx.rect(0, 0, ow, oh); ctx.clip();
  ctx.transform(f, 0, 0, fy, -rect.x * k * f, -rect.y * k * fy);
  ctx.translate(W / 2 + bgT.x * W, H / 2 + bgT.y * H);
  ctx.rotate((bgT.rot * Math.PI) / 180);
  ctx.scale(bgT.scale, bgT.scale);
  ctx.drawImage(src, (-bw * sc) / 2, (-bh * sc) / 2, bw * sc, bh * sc);
  ctx.restore();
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
  $('#hudFull').textContent = on ? 'Exit preview' : 'Preview';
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
  if (activeTab !== 'assets' && editObj) setEditObj(null);
});
function showTabByName(name: string) { ($(`#tabs button[data-tab="${name}"]`) as HTMLButtonElement | null)?.click(); }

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

async function openEntries(entries: ZipEntry[], zipBlob: Blob | null, label?: string, addAs?: 'item' | 'model') {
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
    if (addAs) { await addSceneObj(store, path, addAs, label || baseName(path).replace(/\.model3\.json$/i, ''), zipBlob || (await writeZip(entries))); return; }
    const m = await DeskModel.load(store, path, gl, canvas.width, canvas.height);
    if (model) { tracker.running && (model.tracking = null); model.dispose(); }
    for (const o of scene) o.m.dispose();
    scene = []; editObj = null; Object.assign(mainT, { x: 0, y: 0, s: 1, rot: 0, flip: false });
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
    loadPartAdj();
    fit();
    $('#empty').hidden = true;
    $('#modelName').textContent = modelLabel;
    ($('#btnExport') as HTMLButtonElement).disabled = false;
    buildAll();
    toast(`Opened ${modelLabel}`);
    restoreScene();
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
  buildModelTab(); buildParamsTab(); buildPartsTab(); buildMotionTab(); buildPhysicsTab(); buildRecordTab(); buildTrackTab(); buildAssetsTab();
}

// ---- Assets: items (like VTube Studio items) and extra models on the same stage ----
const sceneKey = () => `scene:${modelLabel}`;
let sceneTimer = 0;
function saveSceneSoon() { clearTimeout(sceneTimer); sceneTimer = window.setTimeout(saveScene, 400); }
function saveScene() {
  if (!model) return;
  saved.set(sceneKey(), {
    main: { ...mainT },
    objs: scene.map((o) => ({ zipName: o.zipName, label: o.label, kind: o.kind, x: o.x, y: o.y, s: o.s, rot: o.rot, flip: o.flip, front: o.front,
      pin: o.pin && o.pin.host === model ? { draw: o.pin.draw, tri: o.pin.tri, bary: o.pin.bary, off: o.pin.off, rot: o.pin.rot, s: o.pin.s } : null })),
  });
}
async function restoreScene() {
  const st = saved.get<any>(sceneKey(), null);
  if (!st || !model) return;
  Object.assign(mainT, st.main || {});
  const host = model;
  for (const d of st.objs || []) {
    const blob = await getAsset(d.zipName);
    if (!blob || model !== host) continue;
    try {
      const store = new FileStore(await readZip(await blob.arrayBuffer()));
      const path = store.modelJsons()[0];
      if (!path) continue;
      const m = await DeskModel.load(store, path, gl, canvas.width, canvas.height);
      const o: SceneObj = { id: `o${Date.now()}${Math.random()}`, label: d.label, kind: d.kind, m, x: d.x, y: d.y, s: d.s, rot: d.rot, flip: !!d.flip, front: d.front !== false, pin: null, zipName: d.zipName };
      if (d.pin && d.pin.draw < host.core.getDrawableCount()) o.pin = { host, ...d.pin };
      scene.push(o);
    } catch (e) { console.warn('could not restore', d.label, e); }
  }
  buildAssetsTab();
  if (scene.length) toast(`Stage restored: ${scene.length} item${scene.length > 1 ? 's' : ''}/model${scene.length > 1 ? 's' : ''}`);
}
async function addSceneObj(store: FileStore, path: string, kind: 'item' | 'model', label: string, zip: Blob) {
  if (!model) { toast('Open your main model first', true); return; }
  const m = await DeskModel.load(store, path, gl, canvas.width, canvas.height);
  const zipName = `${kind}:${label}`;
  // items start small on the upper right of the model, collab models beside it
  const n = scene.filter((o) => o.kind === kind).length;
  const o: SceneObj = kind === 'item'
    ? { id: `o${Date.now()}`, label, kind, m, x: mainT.x + 0.35 + n * 0.1, y: mainT.y + 0.45, s: 0.35, rot: 0, flip: false, front: true, pin: null, zipName }
    : { id: `o${Date.now()}`, label, kind, m, x: mainT.x + 1.1 * (n + 1), y: mainT.y, s: 1, rot: 0, flip: false, front: false, pin: null, zipName };
  scene.push(o);
  await saveAsset(zipName, zip);
  setEditObj(o);
  saveScene();
  showTabByName('assets');
  toast(kind === 'item' ? `${label} added. Drag it onto the model, then tap "Pin".` : `${label} added beside your model`);
}
function removeObj(o: SceneObj) {
  scene = scene.filter((x) => x !== o);
  for (const x of scene) if (x.pin?.host === o.m) x.pin = null;
  if (editObj === o) editObj = null;
  o.m.dispose();
  saveScene(); buildAssetsTab(); updateEditBanner();
}
function setEditObj(o: SceneObj | null) {
  editObj = o;
  updateEditBanner();
  buildAssetsTab();
}
const editBanner = h('div', { class: 'edit-banner', hidden: true });
stage.append(editBanner);
function updateEditBanner() {
  if (!editObj) { editBanner.hidden = true; return; }
  editBanner.hidden = false;
  editBanner.replaceChildren(h('span', null, `Moving ${editObj.label}: drag · two fingers / wheel = size & turn`), h('button', { class: 'btn small', onclick: () => setEditObj(null) }, 'Done'));
}
let objInputs: (() => void)[] = [];
function syncObjInputs() { objInputs.forEach((f) => f()); }
const assetZip = h('input', { type: 'file', accept: '.zip', hidden: true }) as HTMLInputElement;
const assetDir = h('input', { type: 'file', hidden: true, multiple: true }) as HTMLInputElement;
assetDir.setAttribute('webkitdirectory', '');
let assetKind: 'item' | 'model' = 'item';
document.body.append(assetZip, assetDir);
assetZip.onchange = async () => { const f = assetZip.files?.[0]; assetZip.value = ''; if (!f) return; try { toast('Opening…'); await openEntries(await readZip(await f.arrayBuffer()), f, f.name.replace(/\.zip$/i, ''), assetKind); } catch (e: any) { toast(e.message || String(e), true); } };
assetDir.onchange = async () => {
  const files = [...(assetDir.files || [])]; assetDir.value = '';
  if (!files.length) return;
  const entries: ZipEntry[] = [];
  for (const f of files) entries.push({ path: (f as any).webkitRelativePath || f.name, data: new Uint8Array(await f.arrayBuffer()) });
  await openEntries(entries, null, undefined, assetKind);
};
function askAsset(kind: 'item' | 'model') {
  assetKind = kind;
  modal((close) => [h('h3', null, kind === 'item' ? 'Add a Live2D item' : 'Add another model'),
    h('p', { class: 'note' }, 'Pick the ZIP of the Live2D model, or its folder (with the .model3.json inside).'),
    h('div', { class: 'row wrap' }, h('button', { class: 'btn primary', onclick: () => { close(); assetZip.click(); } }, 'ZIP file'), h('button', { class: 'btn', onclick: () => { close(); assetDir.click(); } }, 'Folder'), h('button', { class: 'btn', onclick: close }, 'Cancel'))]);
}
function objControls(o: { x: number; y: number; s: number; rot: number; flip: boolean }, after: () => void) {
  const row = (label: string, min: number, max: number, step: number, get: () => number, set: (v: number) => void, unit: string) => {
    const num = h('input', { type: 'number', class: 'num', step, value: +get().toFixed(2) });
    const r = h('input', { type: 'range', min, max, step, value: get() });
    const apply = (v: number) => { set(v); after(); };
    r.oninput = () => { apply(+r.value); num.value = String(+(+r.value).toFixed(2)); };
    num.oninput = () => { if (num.value === '' || isNaN(+num.value)) return; apply(+num.value); r.value = num.value; };
    objInputs.push(() => { if (document.activeElement !== num) num.value = String(+get().toFixed(2)); if (document.activeElement !== r) r.value = String(get()); });
    return h('div', { class: 'bg-row' }, h('span', { class: 'muted' }, label), r, num, h('small', { class: 'muted' }, unit));
  };
  return h('div', { class: 'bg-ctl' },
    row('Size', 2, 300, 1, () => o.s * 100, (v) => (o.s = Math.max(0.02, v / 100)), '%'),
    row('Rotate', -180, 180, 1, () => (-o.rot * 180) / Math.PI, (v) => (o.rot = (-v * Math.PI) / 180), '°'),
    row('Move ↔', -300, 300, 1, () => o.x * 50, (v) => (o.x = v / 50), ''),
    row('Move ↕', -300, 300, 1, () => o.y * 50, (v) => (o.y = v / 50), ''),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: o.flip, onchange: (e: any) => { o.flip = e.target.checked; after(); } }), 'Mirror'));
}
function buildAssetsTab() {
  const b = body('assets');
  if (!b) return;
  b.replaceChildren();
  objInputs = [];
  if (!model) { b.append(h('p', { class: 'note' }, 'Open your main model first, then add items or other models here.')); return; }
  b.append(h('div', { class: 'row wrap' },
    h('button', { class: 'btn primary', onclick: () => askAsset('item') }, '+ Live2D item'),
    h('button', { class: 'btn', onclick: () => askAsset('model') }, '+ Another model')),
    h('p', { class: 'note' }, 'Items are small Live2D models such as hats, glasses, pets or props, like the items in VTube Studio. Tap an item on the stage (while this tab is open) to select it, drag it, and use two fingers or the mouse wheel to resize and turn it. Pin sticks it to the part of your model under it, so it turns, tilts and moves with the head. "Another model" puts a second VTuber beside yours for a collab preview or recording. Everything here is remembered for this model on this device and is included in recordings.'));
  const after = () => { for (const o of scene) if (o.pin && o === editObj && model) o.pin = makePin(o, model, sceneMatrix(mainT)); saveSceneSoon(); };
  // main model placement (useful with a second model)
  const mainBox = h('details', { class: 'pgroup', open: scene.some((o) => o.kind === 'model') }, h('summary', null, `Main model: ${modelLabel}`), objControls(mainT, () => saveSceneSoon()));
  b.append(mainBox);
  if (!scene.length) { b.append(h('p', { class: 'status' }, 'Nothing added yet.')); return; }
  for (const o of [...scene].reverse()) {
    const on = editObj === o;
    const head = h('div', { class: 'list-item' + (on ? ' on' : ''), onclick: () => setEditObj(on ? null : o) },
      h('span', { class: 't' }, `${o.kind === 'item' ? '🎀' : '🧍'} ${o.label}`),
      h('small', { class: 'muted' }, [o.pin ? '📌 pinned' : '', o.front ? 'front' : 'behind'].filter(Boolean).join(' · ')));
    b.append(head);
    if (!on) continue;
    const box = h('div', { class: 'adj-box' },
      objControls(o, after),
      h('div', { class: 'row wrap' },
        o.pin ? h('button', { class: 'btn small', onclick: () => { o.pin = null; saveScene(); buildAssetsTab(); toast(`${o.label} unpinned`); } }, 'Unpin')
          : h('button', { class: 'btn small primary', onclick: () => { o.pin = makePin(o, model!, sceneMatrix(mainT)); saveScene(); buildAssetsTab(); toast(o.pin ? `${o.label} pinned to ${modelLabel}` : 'Move it over your model first', !o.pin); } }, `📌 Pin to ${modelLabel}`),
        h('button', { class: 'btn small', onclick: () => { o.front = !o.front; saveScene(); buildAssetsTab(); } }, o.front ? 'Put behind' : 'Put in front'),
        h('button', { class: 'btn small', onclick: () => { const i = scene.indexOf(o); if (i < scene.length - 1) { scene.splice(i, 1); scene.splice(i + 1, 0, o); saveScene(); buildAssetsTab(); } } }, '▲ Up'),
        h('button', { class: 'btn small', onclick: () => { const i = scene.indexOf(o); if (i > 0) { scene.splice(i, 1); scene.splice(i - 1, 0, o); saveScene(); buildAssetsTab(); } } }, '▼ Down'),
        h('button', { class: 'btn small danger', onclick: () => removeObj(o) }, 'Remove')),
      o.pin ? h('p', { class: 'status' }, 'Pinned: it follows the part it sits on. Dragging it re-pins it where you drop it.') : null);
    b.append(box);
  }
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
  const fitSel = h('select', { onchange: (e: any) => { bgFit = e.target.value; stage.style.setProperty('--fit', bgFit); applyBgT(); } }, h('option', { value: 'cover', selected: bgFit === 'cover' }, 'Fill (crop)'), h('option', { value: 'contain', selected: bgFit === 'contain' }, 'Fit (whole picture)'));
  b.append(h('h2', null, 'Stage background'), h('div', { class: 'chips' },
    ...[['Checker', 'bg-checker'], ['White', 'bg-white'], ['Black', 'bg-black'], ['Green', 'bg-green']].map(([n, c]) => h('button', { class: 'chip', onclick: () => setBg(c) }, n)), custom),
    h('div', { class: 'row wrap', style: 'margin-top:8px' },
      h('button', { class: 'btn', onclick: () => bgInput.click() }, bgMedia ? 'Change picture / video' : 'Picture, GIF or video…'),
      bgMedia ? h('button', { class: 'btn danger', onclick: () => { clearBgMedia(); buildModelTab(); } }, 'Remove') : null),
    bgMedia ? h('div', { class: 'row', style: 'margin-top:8px' }, h('span', { class: 'muted grow' }, bgMedia.name), fitSel) : h('p', { class: 'note' }, 'Your own picture, animated GIF or MP4 sits behind the model and can be recorded with it.'),
    bgMedia ? bgControls() : null,
  h('p', { class: 'status' }, 'Cubism Core and Framework © Live2D Inc., used under the Live2D Proprietary and Open Software licenses.'));
}
function bgControls() {
  const row = (label: string, min: number, max: number, step: number, get: () => number, set: (v: number) => void, unit: string) => {
    const num = h('input', { type: 'number', class: 'num', step, value: +get().toFixed(2) });
    const r = h('input', { type: 'range', min, max, step, value: get() });
    r.oninput = () => { set(+r.value); num.value = String(+(+r.value).toFixed(2)); applyBgT(); };
    num.oninput = () => { if (num.value === '' || isNaN(+num.value)) return; set(+num.value); r.value = num.value; applyBgT(); };
    return h('div', { class: 'bg-row' }, h('span', { class: 'muted' }, label), r, num, h('small', { class: 'muted' }, unit));
  };
  const box = h('div', { class: 'bg-ctl' },
    row('Size', 10, 400, 1, () => bgT.scale * 100, (v) => (bgT.scale = Math.max(0.01, v / 100)), '%'),
    row('Rotate', -180, 180, 1, () => bgT.rot, (v) => (bgT.rot = v), '°'),
    row('Move X', -100, 100, 1, () => bgT.x * 100, (v) => (bgT.x = v / 100), '%'),
    row('Move Y', -100, 100, 1, () => bgT.y * 100, (v) => (bgT.y = v / 100), '%'),
    h('div', { class: 'row wrap' },
      h('button', { class: 'btn small', onclick: () => { bgT.rot = (Math.round(bgT.rot / 90) * 90 + 90 + 180) % 360 - 180; applyBgT(); buildModelTab(); } }, 'Rotate 90°'),
      h('button', { class: 'btn small', onclick: () => { Object.assign(bgT, { scale: 1, rot: 0, x: 0, y: 0 }); applyBgT(); buildModelTab(); } }, 'Reset')),
    h('p', { class: 'note' }, 'Size, rotation and position of your background picture or video. Recordings use the same placement.'));
  return box;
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
let paramRows: { i: number; row: HTMLElement; range: HTMLInputElement; val: HTMLElement; hold?: HTMLElement }[] = [];
// Plain-language names for the standard Cubism parameters: [group, label, low end, high end]
const PARAM_INFO: Record<string, [string, string, string, string]> = {
  ParamAngleX: ['Head', 'Turn left / right', 'left', 'right'], ParamAngleY: ['Head', 'Look up / down', 'down', 'up'], ParamAngleZ: ['Head', 'Tilt', 'left', 'right'],
  ParamEyeLOpen: ['Eyes', 'Left eye open', 'closed', 'open'], ParamEyeROpen: ['Eyes', 'Right eye open', 'closed', 'open'],
  ParamEyeLSmile: ['Eyes', 'Left eye smile', 'none', 'smile'], ParamEyeRSmile: ['Eyes', 'Right eye smile', 'none', 'smile'],
  ParamEyeBallX: ['Eyes', 'Pupils left / right', 'left', 'right'], ParamEyeBallY: ['Eyes', 'Pupils up / down', 'down', 'up'], ParamEyeBallForm: ['Eyes', 'Pupil size', 'small', 'big'],
  ParamEyeLWide: ['Eyes', 'Left eye wide', 'normal', 'wide'], ParamEyeRWide: ['Eyes', 'Right eye wide', 'normal', 'wide'], ParamEyeLSquint: ['Eyes', 'Left eye squint', 'normal', 'squint'], ParamEyeRSquint: ['Eyes', 'Right eye squint', 'normal', 'squint'],
  ParamBrowLY: ['Brows', 'Left brow up / down', 'down', 'up'], ParamBrowRY: ['Brows', 'Right brow up / down', 'down', 'up'], ParamBrowLX: ['Brows', 'Left brow in / out', 'in', 'out'], ParamBrowRX: ['Brows', 'Right brow in / out', 'in', 'out'],
  ParamBrowLAngle: ['Brows', 'Left brow angle', 'down', 'up'], ParamBrowRAngle: ['Brows', 'Right brow angle', 'down', 'up'], ParamBrowLForm: ['Brows', 'Left brow shape', 'angry', 'happy'], ParamBrowRForm: ['Brows', 'Right brow shape', 'angry', 'happy'],
  ParamMouthOpenY: ['Mouth', 'Mouth open', 'closed', 'open'], ParamMouthForm: ['Mouth', 'Mouth shape', 'frown', 'smile'], ParamMouthX: ['Mouth', 'Mouth left / right', 'left', 'right'],
  ParamMouthFunnel: ['Mouth', 'Mouth "oo" shape', 'none', 'oo'], ParamMouthPuckerWiden: ['Mouth', 'Pucker / wide', 'pucker', 'wide'], ParamJawOpen: ['Mouth', 'Jaw open', 'closed', 'open'],
  ParamMouthPressLipOpen: ['Mouth', 'Lips press / part', 'press', 'part'], ParamMouthShrug: ['Mouth', 'Mouth shrug', 'none', 'shrug'], ParamCheekPuff: ['Mouth', 'Cheek puff', 'none', 'puffed'], ParamTongueOut: ['Mouth', 'Tongue out', 'in', 'out'],
  ParamCheek: ['Face', 'Blush', 'none', 'blush'], ParamFaceInflate: ['Face', 'Face puff', 'none', 'puffed'],
  ParamBodyAngleX: ['Body', 'Body turn left / right', 'left', 'right'], ParamBodyAngleY: ['Body', 'Body lean', 'back', 'forward'], ParamBodyAngleZ: ['Body', 'Body tilt', 'left', 'right'], ParamBreath: ['Body', 'Breathing', 'out', 'in'], ParamShoulderY: ['Body', 'Shoulders', 'down', 'up'],
  ParamHairFront: ['Hair', 'Front hair sway', 'left', 'right'], ParamHairSide: ['Hair', 'Side hair sway', 'left', 'right'], ParamHairBack: ['Hair', 'Back hair sway', 'left', 'right'], ParamHairFluffy: ['Hair', 'Hair fluff', 'flat', 'fluffy'],
  ParamArmLA: ['Arms', 'Left arm', 'down', 'up'], ParamArmRA: ['Arms', 'Right arm', 'down', 'up'], ParamArmLB: ['Arms', 'Left arm (2)', 'down', 'up'], ParamArmRB: ['Arms', 'Right arm (2)', 'down', 'up'], ParamHandL: ['Arms', 'Left hand', 'closed', 'open'], ParamHandR: ['Arms', 'Right hand', 'closed', 'open'],
};
const GROUP_ORDER = ['Head', 'Eyes', 'Brows', 'Mouth', 'Face', 'Body', 'Hair', 'Arms'];
/** a friendly name for a parameter: the standard meaning if known, else the model's own name */
function paramLabel(p: { id: string; name: string }) { return PARAM_INFO[p.id]?.[1] || p.name; }
function buildParamsTab() {
  const b = body('params');
  b.replaceChildren();
  paramRows = [];
  if (!model) return;
  const m = model;
  const simple = saved.get<boolean>('paramsSimple', true);
  const search = h('input', { type: 'search', placeholder: 'Search parameters', oninput: () => {
    const q = search.value.toLowerCase();
    for (const r of paramRows) { const p = m.params[r.i]; r.row.hidden = !!q && !(p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q) || paramLabel(p).toLowerCase().includes(q)); }
    b.querySelectorAll('details.pgroup').forEach((d) => { if (q) (d as HTMLDetailsElement).open = true; });
  } });
  const modeSeg = h('div', { class: 'chips' },
    h('button', { class: 'chip' + (simple ? ' on' : ''), onclick: () => { saved.set('paramsSimple', true); buildParamsTab(); } }, 'Simple'),
    h('button', { class: 'chip' + (!simple ? ' on' : ''), onclick: () => { saved.set('paramsSimple', false); buildParamsTab(); } }, 'All (Cubism names)'));
  b.append(modeSeg, h('div', { class: 'row' }, search, h('button', { class: 'btn small', onclick: () => { m.overrides.clear(); paramRows.forEach((r) => r.row.classList.remove('pinned')); paramRows.forEach((r) => r.hold && (r.hold.textContent = 'Hold')); } }, simple ? 'Let all move' : 'Unpin all')),
    h('p', { class: 'note' }, simple
      ? 'Each slider is one movement of the model. They move by themselves (blinking, breathing, tracking, motions). Drag a slider to hold the model in that pose; tap "Holding" to let it move by itself again. Nothing here changes the model file.'
      : 'Drag a slider to hold a value (pinned). Tap Pin to let motions, blink and tracking drive it again.'));
  const groups = new Map<string, typeof m.params>();
  for (const p of m.params) {
    const g = simple ? PARAM_INFO[p.id]?.[0] || 'Other movements of this model' : p.group || 'Parameters';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(p);
  }
  const keys = [...groups.keys()].sort((a, c) => (simple ? (GROUP_ORDER.indexOf(a) + 1 || 99) - (GROUP_ORDER.indexOf(c) + 1 || 99) : 0));
  for (const g of keys) {
    const list = groups.get(g)!;
    const holder: HTMLElement = simple ? h('details', { class: 'pgroup', open: g !== 'Other movements of this model' }, h('summary', null, `${g} (${list.length})`)) : b;
    if (simple) b.append(holder); else if (groups.size > 1) b.append(h('div', { class: 'group-title' }, g));
    for (const p of list) {
      const info = PARAM_INFO[p.id];
      const val = h('span', { class: 'val' }, fmt(p.def));
      const range = h('input', { type: 'range', min: p.min, max: p.max, step: (p.max - p.min) / 400, value: p.def });
      const row = h('div', { class: 'prow' + (simple ? ' simple' : '') });
      const pin = h('button', { class: 'pin', title: simple ? 'Hold this pose / let it move' : 'Pin / unpin' }, simple ? 'Hold' : 'Pin');
      const setHeld = (on: boolean) => { row.classList.toggle('pinned', on); if (simple) pin.textContent = on ? 'Holding' : 'Hold'; };
      range.oninput = () => { m.overrides.set(p.index, +range.value); setHeld(true); val.textContent = fmt(+range.value); };
      range.ondblclick = () => { m.overrides.set(p.index, p.def); range.value = String(p.def); setHeld(true); };
      pin.onclick = () => {
        if (m.overrides.has(p.index)) { m.overrides.delete(p.index); setHeld(false); }
        else { m.overrides.set(p.index, +range.value); setHeld(true); }
      };
      if (m.overrides.has(p.index)) setHeld(true);
      const star = h('button', { class: 'star' + (favToggles().includes(p.id) ? ' on' : ''), title: 'Show as a toggle switch' }, '★');
      star.onclick = () => { const f = favToggles(); const k = f.indexOf(p.id); if (k >= 0) f.splice(k, 1); else f.push(p.id); saved.set(`toggles:${modelLabel}`, f); star.classList.toggle('on', k < 0); toast(k < 0 ? `${p.name} added to Toggles` : `${p.name} removed from Toggles`); };
      if (simple) {
        const ends = info ? h('div', { class: 'ends' }, h('small', null, info[2]), h('small', null, info[3])) : null;
        row.append(h('div', { class: 'name' }, h('span', null, paramLabel(p), ' ', star), h('small', null, info && p.name !== info[1] ? p.name : '')), h('div', { class: 'rwrap' }, range, ends), val, pin);
      } else row.append(h('div', { class: 'name' }, h('span', null, p.name, ' ', star), h('small', null, p.name !== p.id ? p.id : `${fmt(p.min)} … ${fmt(p.max)}`)), range, val, pin);
      holder.append(row);
      paramRows.push({ i: p.index, row, range, val, hold: simple ? pin : undefined });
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

// ---- Parts: show / hide, and size / position for preview + recording ----
function partAdjKey() { return `partAdj:${modelLabel}`; }
function savePartAdj() { if (model) saved.set(partAdjKey(), model.partAdj); }
function loadPartAdj() { if (model) model.partAdj = saved.get<PartAdj[]>(partAdjKey(), []).filter((a) => model!.parts.some((p) => p.id === a.part)); }
function newAdj(part: string): PartAdj { return { part, size: 1, w: 1, h: 1, x: 0, y: 0, rot: 0, anchor: 'center' }; }
function adjEditor(p: { id: string; name: string }, after: () => void) {
  const m = model!;
  let a = m.partAdj.find((x) => x.part === p.id);
  const ensure = () => { if (!a) { a = newAdj(p.id); m.partAdj.push(a); } return a; };
  const wrap = h('div', { class: 'adj' });
  const sl = (label: string, min: number, max: number, step: number, get: () => number, set: (v: number) => void, unit: string) => {
    const num = h('input', { type: 'number', class: 'num', step, value: +get().toFixed(2) });
    const r = h('input', { type: 'range', min, max, step, value: get() });
    r.oninput = () => { set(+r.value); num.value = String(+(+r.value).toFixed(2)); savePartAdj(); after(); };
    num.oninput = () => { if (num.value === '' || isNaN(+num.value)) return; set(+num.value); r.value = num.value; savePartAdj(); after(); };
    return h('div', { class: 'bg-row' }, h('span', { class: 'muted' }, label), r, num, h('small', { class: 'muted' }, unit));
  };
  const cur = () => a || newAdj(p.id);
  const anchors: [PartAdj['anchor'], string][] = [['center', 'Center'], ['top', 'Top'], ['bottom', 'Bottom'], ['left', 'Left'], ['right', 'Right']];
  const anc = h('div', { class: 'chips' }, ...anchors.map(([v, t]) => h('button', { class: 'chip' + (cur().anchor === v ? ' on' : ''), onclick: (e: Event) => { ensure().anchor = v; savePartAdj(); (e.target as HTMLElement).parentElement!.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', c === e.target)); after(); } }, t)));
  // follow a parameter (simple names)
  const link = h('select', null, h('option', { value: '' }, 'Always (no parameter)'),
    ...m.params.map((q) => h('option', { value: q.id, selected: cur().link?.param === q.id }, paramLabel(q) + (PARAM_INFO[q.id] && q.name !== paramLabel(q) ? ` · ${q.name}` : ''))));
  const dir = h('select', null, ...([['up', 'as the slider goes up'], ['down', 'as the slider goes down'], ['both', 'both ways']] as const).map(([v, t]) => h('option', { value: v, selected: (cur().link?.dir || 'up') === v }, t)));
  const dirRow = h('label', { class: 'field', hidden: !cur().link }, 'Grows in', dir);
  link.onchange = () => { const x = ensure(); x.link = link.value ? { param: link.value, dir: (dir.value as any) || 'up' } : undefined; dirRow.hidden = !x.link; savePartAdj(); after(); };
  dir.onchange = () => { const x = ensure(); if (x.link) x.link.dir = dir.value as any; savePartAdj(); after(); };
  wrap.append(
    sl('Size', 10, 300, 1, () => cur().size * 100, (v) => (ensure().size = v / 100), '%'),
    sl('Width', 10, 300, 1, () => cur().w * 100, (v) => (ensure().w = v / 100), '%'),
    sl('Height', 10, 300, 1, () => cur().h * 100, (v) => (ensure().h = v / 100), '%'),
    sl('Move ↔', -30, 30, 0.1, () => cur().x * 100, (v) => (ensure().x = v / 100), '%'),
    sl('Move ↕', -30, 30, 0.1, () => cur().y * 100, (v) => (ensure().y = v / 100), '%'),
    sl('Rotate', -180, 180, 1, () => cur().rot, (v) => (ensure().rot = v), '°'),
    h('div', { class: 'muted', style: 'margin-top:6px' }, 'Grow from'), anc,
    h('label', { class: 'field' }, 'Change with a movement', link), dirRow,
    h('div', { class: 'row wrap' },
      h('button', { class: 'btn small', onclick: () => { m.partAdj = m.partAdj.filter((x) => x !== a); a = undefined; savePartAdj(); after(); buildPartsTab(); } }, 'Reset this part')));
  return wrap;
}
function buildPartsTab() {
  const b = body('parts');
  b.replaceChildren();
  if (!model) return;
  const m = model;
  const search = h('input', { type: 'search', placeholder: 'Search parts' });
  const rows: { p: (typeof m.parts)[0]; row: HTMLElement }[] = [];
  search.oninput = () => { const q = search.value.toLowerCase(); rows.forEach(({ p, row }) => (row.hidden = !!q && !(p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q)))); };
  const changedList = h('div');
  const refreshChanged = () => {
    changedList.replaceChildren();
    if (!m.partAdj.length) return;
    changedList.append(h('div', { class: 'group-title' }, `Resized parts (${m.partAdj.length})`),
      ...m.partAdj.map((a) => { const p = m.parts.find((x) => x.id === a.part); return h('div', { class: 'bound-row' }, h('span', { class: 't' }, p?.name || a.part), h('small', { class: 'muted' }, `${Math.round(a.size * 100)}%${a.rot ? ` · ${a.rot}°` : ''}${a.link ? ` · with ${paramLabel(m.params[m.paramIndex(a.link.param)] || { id: a.link.param, name: a.link.param })}` : ''}`), h('button', { class: 'mini danger', onclick: () => { m.partAdj = m.partAdj.filter((x) => x !== a); savePartAdj(); buildPartsTab(); } }, '✕')); }),
      h('button', { class: 'btn small', style: 'margin-top:6px', onclick: () => { m.partAdj = []; savePartAdj(); buildPartsTab(); } }, 'Reset all sizes'));
  };
  refreshChanged();
  b.append(h('div', { class: 'row' }, search, h('button', { class: 'btn small', onclick: () => { m.partOverrides.clear(); buildPartsTab(); } }, 'Show all')),
    h('p', { class: 'note' }, 'On / Off and the slider hide or fade a part. "Size" makes a part bigger or smaller, moves or turns it, for the preview and your recordings. It can also follow a movement, for example eyes that grow as the mouth opens. The model file is never changed: to keep a size for good, change it in Cubism Editor. Sizes are remembered for this model on this device.'),
    changedList);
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
    const has = m.partAdj.some((a) => a.part === p.id);
    const sizeBtn = h('button', { class: 'pin' + (has ? ' on' : ''), title: 'Size, position and rotation' }, 'Size');
    const box = h('div', { class: 'adj-box', hidden: true });
    sizeBtn.onclick = () => {
      box.hidden = !box.hidden;
      if (!box.hidden && !box.childElementCount) box.append(adjEditor(p, () => { sizeBtn.classList.toggle('on', m.partAdj.some((a) => a.part === p.id)); refreshChanged(); }));
    };
    row.append(h('div', { class: 'name' }, h('span', null, p.name), h('small', null, p.name !== p.id ? p.id : '')), range, val, h('div', { class: 'pbtns' }, eye, sizeBtn));
    const holder = h('div', null, row, box);
    b.append(holder);
    rows.push({ p, row: holder });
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
    // toggles that change the same parameters take turns: switching one on switches the others off
    const swap = saved.get<boolean>('toggleSwap', true);
    const ids = (n: string) => new Set<string>((m.expressionJson.get(n)?.Parameters || []).map((q: any) => q.Id));
    const clash = (a: string, b: string) => { const A = ids(a); for (const x of ids(b)) if (A.has(x)) return true; return false; };
    const chips: HTMLElement[] = [];
    const sync = () => chips.forEach((c) => c.classList.toggle('on', m.toggleOn.has(c.dataset.n!)));
    for (const name of ex) {
      const c = h('button', { class: 'chip' + (m.toggleOn.has(name) ? ' on' : ''), 'data-n': name }, name);
      c.onclick = () => {
        if (m.toggleOn.has(name)) m.toggleOn.delete(name);
        else {
          const off = swap ? [...m.toggleOn].filter((o) => o !== name && clash(o, name)) : [];
          off.forEach((o) => m.toggleOn.delete(o));
          m.toggleOn.add(name);
          if (off.length) toast(`${name} on · ${off.join(', ')} off (they change the same parameters)`);
        }
        sync();
      };
      chips.push(c); wrap.append(c);
    }
    const sw = h('label', { class: 'check', style: 'margin:8px 0 2px' }, h('input', { type: 'checkbox', checked: swap, onchange: (e: any) => { saved.set('toggleSwap', e.target.checked); renderToggles(el); if (el.id === 'togglePop') popHeader(el); } }), 'Overlapping toggles take turns');
    el.append(h('div', { class: 'muted', style: 'margin-bottom:6px' }, swap ? 'Expressions (toggles that change the same parameters switch each other off)' : 'Expressions (several can be on at once)'), wrap, sw);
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
  if (!pop.hidden) { renderToggles(pop); popHeader(pop); }
};
function popHeader(pop: HTMLElement) { pop.prepend(h('div', { class: 'row' }, h('strong', { class: 'grow' }, 'Toggles'), h('button', { class: 'btn small', onclick: () => (pop.hidden = true) }, 'Close'))); }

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
    for (let i = 0; i < warmSteps; i++) stepAll(dt);
    if (info) m.playMotion(info);

    const rect = frameRect();
    for (let i = 0; i < n; i++) {
      if (cancelRender) throw new Error('cancelled');
      if (bgVideo && bgVideo.duration) await seekVideo(bgVideo, (bgStart + i / fps) % bgVideo.duration);
      stepAll(dt);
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
