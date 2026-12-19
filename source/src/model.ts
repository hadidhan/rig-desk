// Live2D model wrapper built on the official Cubism Web Framework.
// Loads everything from an in-memory file map (from a ZIP or picked files),
// so it works offline and from the tablet's file picker.
import { CubismDefaultParameterId } from '@framework/cubismdefaultparameterid';
import { CubismModelSettingJson } from '@framework/cubismmodelsettingjson';
import { BreathParameterData, CubismBreath } from '@framework/effect/cubismbreath';
import { CubismEyeBlink } from '@framework/effect/cubismeyeblink';
import { CubismFramework } from '@framework/live2dcubismframework';
import { CubismMatrix44 } from '@framework/math/cubismmatrix44';
import { CubismUserModel } from '@framework/model/cubismusermodel';
import { ACubismMotion } from '@framework/motion/acubismmotion';
import { CubismMotion } from '@framework/motion/cubismmotion';
import { CubismPhysics } from '@framework/physics/cubismphysics';
import { csmVector } from '@framework/type/csmvector';
import { csmMap } from '@framework/type/csmmap';

export class FileStore {
  /** original path -> bytes */
  files = new Map<string, Uint8Array>();
  private lower = new Map<string, string>();
  constructor(entries: { path: string; data: Uint8Array }[]) {
    for (const e of entries) this.put(e.path, e.data);
  }
  put(path: string, data: Uint8Array) {
    const p = normPath(path);
    this.files.set(p, data);
    this.lower.set(p.toLowerCase(), p);
  }
  real(path: string): string | null {
    const p = normPath(path);
    if (this.files.has(p)) return p;
    return this.lower.get(p.toLowerCase()) ?? null;
  }
  get(path: string): Uint8Array | null {
    const r = this.real(path);
    return r ? this.files.get(r)! : null;
  }
  modelJsons(): string[] {
    return [...this.files.keys()].filter((p) => /\.model3\.json$/i.test(p)).sort();
  }
}

export function normPath(p: string): string {
  const out: string[] = [];
  for (const s of p.replace(/\\/g, '/').split('/')) {
    if (!s || s === '.') continue;
    if (s === '..') out.pop(); else out.push(s);
  }
  return out.join('/');
}

export function dirOf(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i + 1);
}

const td = new TextDecoder();
export const readJson = (u8: Uint8Array) => JSON.parse(td.decode(u8).replace(/^﻿/, ''));
const ab = (u8: Uint8Array): ArrayBuffer => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;

export interface MotionInfo { key: string; group: string; index: number; file: string; duration: number; loop: boolean; }
export interface ParamInfo { index: number; id: string; name: string; group: string; min: number; max: number; def: number; }
export interface PartInfo { index: number; id: string; name: string; }
/** a part resized / moved / turned for preview and recording only (the model file is not changed) */
export interface PartAdj {
  part: string;            // part id
  size: number;            // 1 = as drawn
  w: number; h: number;    // extra width / height (1 = as drawn)
  x: number; y: number;    // move, as a fraction of the model's height
  rot: number;             // degrees
  anchor: 'center' | 'top' | 'bottom' | 'left' | 'right';
  link?: { param: string; dir: 'up' | 'down' | 'both' }; // the change follows a parameter
}

export class DeskModel extends CubismUserModel {
  store: FileStore;
  modelPath: string;
  base: string;
  settingJson: any;
  setting: CubismModelSettingJson;
  cdi: any = null;
  motionList: MotionInfo[] = [];
  motionMap = new Map<string, CubismMotion>();
  expressionJson = new Map<string, any>();
  expressionFile = new Map<string, string>();
  expressionMotion = new Map<string, ACubismMotion>();
  physicsJson: any = null;
  physicsOriginal: string | null = null;
  physicsPath: string | null = null;
  params: ParamInfo[] = [];
  private pIndex = new Map<string, number>();
  /** expressions switched on as toggles (can be stacked, like VTube Studio hotkeys) */
  toggleOn = new Set<string>();
  private toggleW = new Map<string, number>();
  parts: PartInfo[] = [];
  private lookIds: { id: any; x: number; y: number; xy: number }[] = [];
  textures: WebGLTexture[] = [];
  gl: WebGL2RenderingContext;

  useBlink = true; useBreath = true; usePhysics = true; useLook = true; autoIdle = true;
  overrides = new Map<number, number>();
  partOverrides = new Map<number, number>();
  /** part size adjustments (preview + recording) */
  partAdj: PartAdj[] = [];
  private partDraws: number[][] | null = null;
  private vOrig = new Map<number, Float32Array>();   // the model's own vertices
  private vMine = new Map<number, Float32Array>();   // what we wrote last frame
  tracking: Map<number, number> | null = null;
  driver: ((m: DeskModel, dt: number) => void) | null = null; // test sway etc.
  currentExpression: string | null = null;
  playing: MotionInfo | null = null;
  loopMotion = false;
  time = 0;
  private motionUpdated = false;
  loadStep = 'Reading model3.json';
  private idleGroup: string | null = null;

  static async load(store: FileStore, modelPath: string, gl: WebGL2RenderingContext, w: number, h: number): Promise<DeskModel> {
    const m = new DeskModel();
    try { await m.setup(store, modelPath, gl, w, h); }
    catch (e: any) { try { m.release(); } catch { /* half-built */ } throw new Error(`${m.loadStep}: ${e?.message || e}`); }
    return m;
  }

  private need(rel: string): Uint8Array {
    const d = this.store.get(this.base + rel);
    if (!d) throw new Error(`Missing file: ${rel}`);
    return d;
  }
  file(rel: string): Uint8Array | null { return this.store.get(this.base + rel); }

  private async setup(store: FileStore, modelPath: string, gl: WebGL2RenderingContext, w: number, h: number) {
    this.store = store; this.modelPath = modelPath; this.base = dirOf(modelPath); this.gl = gl;
    const sBytes = store.get(modelPath)!;
    this.settingJson = readJson(sBytes);
    this.setting = new CubismModelSettingJson(ab(sBytes), sBytes.byteLength);
    const refs = this.settingJson.FileReferences || {};

    this.loadStep = `Reading ${refs.Moc || '.moc3 (not listed in model3.json)'}`;
    const moc = this.need(refs.Moc);
    if (String.fromCharCode(moc[0], moc[1], moc[2], moc[3]) !== 'MOC3') throw new Error('this is not a Cubism .moc3 file, or it is damaged (was the ZIP fully downloaded?)');
    const core = (globalThis as any).Live2DCubismCore;
    const latest = core?.Version?.csmGetLatestMocVersion?.();
    const names: Record<number, string> = { 1: '3.0', 2: '3.3', 3: '4.0', 4: '4.2', 5: '5.0', 6: '5.3' };
    if (latest && moc[4] > latest) throw new Error(`the model was exported for Cubism ${names[moc[4]] || 'newer than ' + names[latest]}, but the Cubism Core on the web reads up to ${names[latest] || latest}. In Cubism Editor, export again with the SDK version set to ${names[latest] || 'an older version'}.`);
    this.loadModel(ab(moc), false);
    if (!this._model) throw new Error('This .moc3 could not be read. It may be from a newer Cubism version than the loaded Core.');
    const ids = CubismFramework.getIdManager();

    this.loadStep = 'Reading parameter names';
    // Display info (names for params/parts)
    if (refs.DisplayInfo) { const d = this.file(refs.DisplayInfo); if (d) try { this.cdi = readJson(d); } catch { /* ignore */ } }
    this.buildInfo();

    this.loadStep = 'Reading expressions';
    // Expressions
    for (const e of refs.Expressions || []) {
      const d = this.file(e.File);
      if (!d) continue;
      try { this.expressionJson.set(e.Name, readJson(d)); } catch { continue; }
      this.expressionFile.set(e.Name, e.File);
      this.rebuildExpression(e.Name);
    }

    this.loadStep = 'Reading physics';
    // Physics
    if (refs.Physics) {
      const d = this.file(refs.Physics);
      if (d) {
        this.physicsPath = refs.Physics;
        this.physicsOriginal = td.decode(d);
        this.physicsJson = JSON.parse(this.physicsOriginal.replace(/^﻿/, ''));
        this.loadPhysics(ab(d), d.byteLength);
      }
    }
    if (refs.Pose) { const d = this.file(refs.Pose); if (d) this.loadPose(ab(d), d.byteLength); }

    if (this.setting.getEyeBlinkParameterCount() > 0) this._eyeBlink = CubismEyeBlink.create(this.setting);
    const id = (s: string) => ids.getId(s);
    this._breath = CubismBreath.create();
    const breath = new csmVector<BreathParameterData>();
    breath.pushBack(new BreathParameterData(id(CubismDefaultParameterId.ParamAngleX), 0, 15, 6.5345, 0.5));
    breath.pushBack(new BreathParameterData(id(CubismDefaultParameterId.ParamAngleY), 0, 8, 3.5345, 0.5));
    breath.pushBack(new BreathParameterData(id(CubismDefaultParameterId.ParamAngleZ), 0, 10, 5.5345, 0.5));
    breath.pushBack(new BreathParameterData(id(CubismDefaultParameterId.ParamBodyAngleX), 0, 4, 15.5345, 0.5));
    breath.pushBack(new BreathParameterData(id(CubismDefaultParameterId.ParamBreath), 0.5, 0.5, 3.2345, 1));
    this._breath.setParameters(breath);
    this.lookIds = [
      { id: id(CubismDefaultParameterId.ParamAngleX), x: 30, y: 0, xy: 0 },
      { id: id(CubismDefaultParameterId.ParamAngleY), x: 0, y: 30, xy: 0 },
      { id: id(CubismDefaultParameterId.ParamAngleZ), x: 0, y: 0, xy: -30 },
      { id: id(CubismDefaultParameterId.ParamBodyAngleX), x: 10, y: 0, xy: 0 },
      { id: id(CubismDefaultParameterId.ParamEyeBallX), x: 1, y: 0, xy: 0 },
      { id: id(CubismDefaultParameterId.ParamEyeBallY), x: 0, y: 1, xy: 0 },
    ];

    const eyeIds = new csmVector<any>(); for (let i = 0; i < this.setting.getEyeBlinkParameterCount(); i++) eyeIds.pushBack(this.setting.getEyeBlinkParameterId(i));
    const lipIds = new csmVector<any>(); for (let i = 0; i < this.setting.getLipSyncParameterCount(); i++) lipIds.pushBack(this.setting.getLipSyncParameterId(i));

    const layout = new csmMap<string, number>();
    this.setting.getLayoutMap(layout);
    this._modelMatrix.setupFromLayout(layout);

    this.loadStep = 'Reading motions';
    // Motions
    const motions = refs.Motions || {};
    for (const group of Object.keys(motions)) {
      (motions[group] as any[]).forEach((mo, index) => {
        const d = this.file(mo.File);
        if (!d) return;
        let meta: any = {};
        try { meta = readJson(d).Meta || {}; } catch { return; }
        const key = `${group}_${index}`;
        const motion = this.loadMotion(ab(d), d.byteLength, key, null, null, this.setting, group, index);
        if (!motion) return;
        motion.setEffectIds(eyeIds, lipIds);
        this.motionMap.set(key, motion);
        this.motionList.push({ key, group, index, file: mo.File, duration: meta.Duration ?? 0, loop: !!meta.Loop });
      });
      if (group.toLowerCase() === 'idle') this.idleGroup = group;
    }
    this._model.saveParameters();

    // Renderer + textures
    this.createRenderer();
    const texFiles: string[] = refs.Textures || [];
    for (let i = 0; i < texFiles.length; i++) {
      this.loadStep = `Loading texture ${texFiles[i]}`;
      const tex = await this.makeTexture(this.need(texFiles[i]));
      this.textures.push(tex);
      this.getRenderer().bindTexture(i, tex);
    }
    this.loadStep = 'Starting the renderer';
    this.getRenderer().setIsPremultipliedAlpha(true);
    // sharper clipping masks (eyes, mouth) when zoomed in; default is 256
    try { this.getRenderer().setClippingMaskBufferSize(2048); } catch { /* model without masks */ }
    this.getRenderer().startUp(gl);
  }

  private async makeTexture(bytes: Uint8Array): Promise<WebGLTexture> {
    const gl = this.gl;
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/png' }));
    const img = new Image();
    try {
      await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = () => rej(new Error('the image could not be decoded')); img.src = url; });
    } finally { URL.revokeObjectURL(url); }
    const max = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    if (img.naturalWidth > max || img.naturalHeight > max) throw new Error(`the texture is ${img.naturalWidth} × ${img.naturalHeight} px but this device's graphics allow at most ${max} px`);
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return tex;
  }

  private buildInfo() {
    const m = this._model;
    const pName = new Map<string, { name: string; group: string }>();
    const gName = new Map<string, string>();
    for (const g of this.cdi?.ParameterGroups || []) gName.set(g.Id, g.Name || g.Id);
    for (const p of this.cdi?.Parameters || []) pName.set(p.Id, { name: p.Name || p.Id, group: gName.get(p.GroupId) || '' });
    const partName = new Map<string, string>();
    for (const p of this.cdi?.Parts || []) partName.set(p.Id, p.Name || p.Id);
    this.params = [];
    for (let i = 0; i < m.getParameterCount(); i++) {
      const id = m.getParameterId(i).getString().s;
      const info = pName.get(id);
      this.pIndex.set(id, i);
      this.params.push({ index: i, id, name: info?.name || id, group: info?.group || '', min: m.getParameterMinimumValue(i), max: m.getParameterMaximumValue(i), def: m.getParameterDefaultValue(i) });
    }
    this.parts = [];
    for (let i = 0; i < m.getPartCount(); i++) {
      const id = m.getPartId(i).getString().s;
      this.parts.push({ index: i, id, name: partName.get(id) || id });
    }
  }

  /** drawables inside each part (its own and its child parts') */
  private drawablesOfPart(pi: number): number[] {
    if (!this.partDraws) {
      const core = this._model.getModel();
      const pp = core.parts.parentIndices, dp = core.drawables.parentPartIndices;
      this.partDraws = Array.from({ length: core.parts.count }, () => []);
      for (let d = 0; d < core.drawables.count; d++) {
        let q = dp[d], g = 0;
        while (q >= 0 && g++ < 200) { this.partDraws[q].push(d); q = pp[q]; }
      }
    }
    return this.partDraws[pi] || [];
  }
  private applyPartAdj() {
    const m = this._model;
    const touched = new Set<number>();
    const H = m.getCanvasHeight() || 1;
    for (const a of this.partAdj) {
      const pi = this.parts.find((p) => p.id === a.part)?.index ?? -1;
      if (pi < 0) continue;
      let wgt = 1;
      if (a.link) {
        const i = this.paramIndex(a.link.param);
        if (i >= 0) {
          const v = m.getParameterValueByIndex(i), p = this.params[i];
          const up = p.max > p.def ? (v - p.def) / (p.max - p.def) : 0, down = p.min < p.def ? (p.def - v) / (p.def - p.min) : 0;
          wgt = a.link.dir === 'up' ? Math.max(0, up) : a.link.dir === 'down' ? Math.max(0, down) : Math.max(0, up, down);
        }
      }
      const draws = this.drawablesOfPart(pi);
      // start each frame from the model's own vertices (the core may not rewrite static meshes)
      for (const d of draws) {
        if (touched.has(d)) continue;
        touched.add(d);
        const cur = m.getDrawableVertices(d), mine = this.vMine.get(d);
        let same = !!mine && mine.length === cur.length;
        if (same) for (let k = 0; k < cur.length; k++) if (cur[k] !== mine![k]) { same = false; break; }
        if (same && this.vOrig.has(d)) cur.set(this.vOrig.get(d)!);
        else this.vOrig.set(d, cur.slice());
      }
      if (wgt <= 0) continue;
      const sx = 1 + (a.size * a.w - 1) * wgt, sy = 1 + (a.size * a.h - 1) * wgt;
      const r = ((a.rot * wgt) * Math.PI) / 180, c = Math.cos(r), sn = Math.sin(r);
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const d of draws) { const v = m.getDrawableVertices(d); for (let k = 0; k < v.length; k += 2) { if (v[k] < x0) x0 = v[k]; if (v[k] > x1) x1 = v[k]; if (v[k + 1] < y0) y0 = v[k + 1]; if (v[k + 1] > y1) y1 = v[k + 1]; } }
      if (!isFinite(x0)) continue;
      // model space has y going up
      const px = a.anchor === 'left' ? x0 : a.anchor === 'right' ? x1 : (x0 + x1) / 2;
      const py = a.anchor === 'top' ? y1 : a.anchor === 'bottom' ? y0 : (y0 + y1) / 2;
      const mx = a.x * H * wgt, my = -a.y * H * wgt;
      for (const d of draws) {
        const v = m.getDrawableVertices(d);
        for (let k = 0; k < v.length; k += 2) {
          const dx = (v[k] - px) * sx, dy = (v[k + 1] - py) * sy;
          v[k] = px + dx * c - dy * sn + mx; v[k + 1] = py + dx * sn + dy * c + my;
        }
      }
    }
    // remember what we wrote; put back drawables no longer adjusted
    for (const d of [...this.vOrig.keys()]) {
      if (touched.has(d)) { this.vMine.set(d, m.getDrawableVertices(d).slice()); continue; }
      const cur = m.getDrawableVertices(d), mine = this.vMine.get(d);
      let same = !!mine && mine.length === cur.length;
      if (same) for (let k = 0; k < cur.length; k++) if (cur[k] !== mine![k]) { same = false; break; }
      if (same) cur.set(this.vOrig.get(d)!);
      this.vOrig.delete(d); this.vMine.delete(d);
    }
  }

  get core() { return this._model; }
  get modelMatrix() { return this._modelMatrix; }
  paramIndex(id: string): number { return this.pIndex.get(id) ?? -1; }
  hasPhysics() { return !!this._physics; }

  /** Re-create the physics engine from the edited JSON. */
  applyPhysicsJson() {
    if (!this.physicsJson) return;
    const bytes = new TextEncoder().encode(JSON.stringify(this.physicsJson));
    const old = this._physics;
    this._physics = CubismPhysics.create(ab(bytes), bytes.byteLength);
    if (old) CubismPhysics.delete(old);
  }

  rebuildExpression(name: string) {
    const json = this.expressionJson.get(name);
    if (!json) return;
    const bytes = new TextEncoder().encode(JSON.stringify(json));
    const old = this.expressionMotion.get(name);
    const mo = this.loadExpression(ab(bytes), bytes.byteLength, name);
    this.expressionMotion.set(name, mo);
    if (old) ACubismMotion.delete(old);
    if (this.currentExpression === name) this.setExpression(name);
  }

  setExpression(name: string | null) {
    this.currentExpression = name;
    if (!name) { this._expressionManager.stopAllMotions(); return; }
    const mo = this.expressionMotion.get(name);
    if (mo) this._expressionManager.startMotion(mo, false);
  }

  playMotion(info: MotionInfo | null) {
    this._motionManager.stopAllMotions();
    this.playing = info;
    if (!info) { this.resetPose(); return; }
    const mo = this.motionMap.get(info.key);
    if (!mo) return;
    mo.setLoop(this.loopMotion); mo.setIsLoop?.(this.loopMotion);
    this._motionManager.setReservePriority(3);
    this._motionManager.startMotionPriority(mo, false, 3);
  }

  resetPose() {
    const m = this._model;
    for (const p of this.params) m.setParameterValueByIndex(p.index, p.def);
    m.saveParameters();
  }

  private applyToggles(dt: number) {
    const m = this._model;
    const names = new Set([...this.toggleOn, ...this.toggleW.keys()]);
    for (const name of names) {
      const json = this.expressionJson.get(name);
      const target = this.toggleOn.has(name) ? 1 : 0;
      let w = this.toggleW.get(name) ?? 0;
      const fade = Math.max(0.05, target ? json?.FadeInTime ?? 0.3 : json?.FadeOutTime ?? 0.3);
      w += Math.max(-dt / fade, Math.min(dt / fade, target - w));
      if (!json || (w <= 0 && !target)) { this.toggleW.delete(name); continue; }
      this.toggleW.set(name, w);
      for (const p of json.Parameters || []) {
        const i = this.paramIndex(p.Id);
        if (i < 0) continue;
        const v = m.getParameterValueByIndex(i);
        const blend = p.Blend || 'Add';
        if (blend === 'Multiply') m.setParameterValueByIndex(i, v * (1 + (p.Value - 1) * w));
        else if (blend === 'Overwrite') m.setParameterValueByIndex(i, v + (p.Value - v) * w);
        else m.setParameterValueByIndex(i, v + p.Value * w);
      }
    }
  }

  setLookTarget(x: number, y: number) { this._dragManager.set(x, y); }

  update(dt: number) {
    const m = this._model;
    this.time += dt;
    m.loadParameters();
    this.motionUpdated = false;
    if (this._motionManager.isFinished()) {
      if (this.playing && this.playing.group !== this.idleGroup) this.playing = null;
      if (this.autoIdle && this.idleGroup) {
        const list = this.motionList.filter((x) => x.group === this.idleGroup);
        if (list.length) {
          const info = list[Math.floor(Math.random() * list.length)];
          const mo = this.motionMap.get(info.key)!;
          mo.setLoop(false); mo.setIsLoop?.(false);
          this._motionManager.startMotionPriority(mo, false, 1);
        }
      }
    } else {
      this.motionUpdated = this._motionManager.updateMotion(m, dt);
    }
    m.saveParameters();

    if (this.useBlink && this._eyeBlink && !this.motionUpdated && !this.tracking) this._eyeBlink.updateParameters(m, dt);
    this._dragManager.update(dt);
    if (this.useLook && !this.tracking) {
      const dx = this._dragManager.getX(), dy = this._dragManager.getY();
      for (const l of this.lookIds) m.addParameterValueById(l.id, l.x * dx + l.y * dy + l.xy * dx * dy);
    }
    if (this.useBreath && this._breath) this._breath.updateParameters(m, dt);
    if (this.tracking) for (const [i, v] of this.tracking) m.setParameterValueByIndex(i, v);
    // expressions and toggles sit on top of tracking, like in VTube Studio
    this._expressionManager?.updateMotion(m, dt);
    this.applyToggles(dt);
    if (this.driver) this.driver(this, dt);
    for (const [i, v] of this.overrides) m.setParameterValueByIndex(i, v);
    if (this.usePhysics && this._physics) this._physics.evaluate(m, dt);
    if (this._pose) this._pose.updateParameters(m, dt);
    for (const [i, v] of this.partOverrides) m.setPartOpacityByIndex(i, v);
    m.update();
    this.applyPartAdj();
  }

  draw(projection: CubismMatrix44, fbo: WebGLFramebuffer | null, viewport: number[]) {
    const mat = projection.clone();
    mat.multiplyByMatrix(this._modelMatrix);
    const r = this.getRenderer();
    r.setMvpMatrix(mat);
    r.setRenderState(fbo as WebGLFramebuffer, viewport);
    r.drawModel();
  }

  dispose() {
    for (const t of this.textures) this.gl.deleteTexture(t);
    this.textures = [];
    this.release();
  }
}
