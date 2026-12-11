// Face tracking with MediaPipe Face Landmarker (on-device; video never leaves the tablet).
// Works like VTube Studio + VBridger: the camera gives named INPUTS, and a mapping table
// sends any input to any model parameter with its own input/output range.
import type { DeskModel } from './model';

const VISION = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.35';
const MODEL = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
const dynImport = new Function('u', 'return import(u)') as (u: string) => Promise<any>;

export interface TrackSettings {
  mirror: boolean; swapEyes: boolean; flipX: boolean; flipY: boolean; flipZ: boolean;
  linkEyes: boolean; focus: boolean; smooth: number;
  lockGaze: boolean; eyeContact: number;
  puffGain: number; tongueGain: number; // set by "Teach"
}

export interface MapRow { input: string; param: string; inMin: number; inMax: number; outMin: number; outMax: number; }

/** Computed inputs: [name, min, max, description] */
export const INPUTS: [string, number, number, string][] = [
  ['FaceAngleX', -30, 30, 'Head turn'], ['FaceAngleY', -30, 30, 'Head nod'], ['FaceAngleZ', -30, 30, 'Head tilt'],
  ['EyeOpenLeft', 0, 1, "Model's left eye"], ['EyeOpenRight', 0, 1, "Model's right eye"],
  ['EyeX', -1, 1, 'Gaze left/right'], ['EyeY', -1, 1, 'Gaze up/down'],
  ['EyeSquintLeft', 0, 1, 'Squint left'], ['EyeSquintRight', 0, 1, 'Squint right'],
  ['MouthOpen', 0, 1, 'Mouth open'], ['MouthSmile', -1, 1, 'Smile / frown'],
  ['JawOpen', 0, 1, 'VBridger: jaw open'], ['MouthX', -1, 1, 'VBridger: mouth sideways'],
  ['MouthFunnel', 0, 1, 'VBridger: funnel (ooh)'], ['MouthPuckerWiden', -1, 1, 'VBridger: pucker ↔ widen'],
  ['MouthPressLipOpen', -1, 1, 'VBridger: press ↔ lips open'], ['MouthShrug', 0, 1, 'VBridger: shrug'],
  ['CheekPuff', 0, 1, 'VBridger: cheek puff'],
  ['TongueOut', 0, 1, 'VBridger: tongue out'],
  ['BrowLeftY', -1, 1, 'Left brow'], ['BrowRightY', -1, 1, 'Right brow'], ['BrowInnerUp', 0, 1, 'Inner brows up'],
  ['BrowAngryLeft', 0, 1, 'Left brow down'], ['BrowAngryRight', 0, 1, 'Right brow down'],
];
export const BLENDSHAPES = ['browDownLeft', 'browDownRight', 'browInnerUp', 'browOuterUpLeft', 'browOuterUpRight', 'cheekPuff', 'cheekSquintLeft', 'cheekSquintRight', 'eyeBlinkLeft', 'eyeBlinkRight', 'eyeLookDownLeft', 'eyeLookDownRight', 'eyeLookInLeft', 'eyeLookInRight', 'eyeLookOutLeft', 'eyeLookOutRight', 'eyeLookUpLeft', 'eyeLookUpRight', 'eyeSquintLeft', 'eyeSquintRight', 'eyeWideLeft', 'eyeWideRight', 'jawForward', 'jawLeft', 'jawOpen', 'jawRight', 'mouthClose', 'mouthDimpleLeft', 'mouthDimpleRight', 'mouthFrownLeft', 'mouthFrownRight', 'mouthFunnel', 'mouthLeft', 'mouthLowerDownLeft', 'mouthLowerDownRight', 'mouthPressLeft', 'mouthPressRight', 'mouthPucker', 'mouthRight', 'mouthRollLower', 'mouthRollUpper', 'mouthShrugLower', 'mouthShrugUpper', 'mouthSmileLeft', 'mouthSmileRight', 'mouthStretchLeft', 'mouthStretchRight', 'mouthUpperUpLeft', 'mouthUpperUpRight', 'noseSneerLeft', 'noseSneerRight', 'tongueOut'];

export function inputRange(name: string): [number, number] {
  const f = INPUTS.find((x) => x[0] === name);
  return f ? [f[1], f[2]] : [0, 1];
}

/** Build a mapping for this model: standard Live2D ids first, then VBridger-style ids found by name. */
export function autoMapping(model: DeskModel): MapRow[] {
  const rows: MapRow[] = [];
  const used = new Set<string>();
  const add = (input: string, param: string | undefined, inR?: [number, number]) => {
    if (!param || used.has(param)) return;
    const p = model.params.find((x) => x.id === param);
    if (!p) return;
    const [a, b] = inR || inputRange(input);
    // eye-open params often go past 1 for a wide-eyed look; normal open is the default (usually 1)
    const outMax = input.startsWith('EyeOpen') ? Math.min(p.max, Math.max(p.def, 1)) : p.max;
    rows.push({ input, param, inMin: a, inMax: b, outMin: p.min, outMax });
    used.add(param);
  };
  const find = (re: RegExp, not?: RegExp) => model.params.find((p) => !used.has(p.id) && (re.test(p.id) || re.test(p.name)) && !(not && (not.test(p.id) || not.test(p.name))))?.id;
  add('FaceAngleX', 'ParamAngleX'); add('FaceAngleY', 'ParamAngleY'); add('FaceAngleZ', 'ParamAngleZ');
  add('FaceAngleX', 'ParamBodyAngleX'); add('FaceAngleZ', 'ParamBodyAngleZ'); add('FaceAngleY', 'ParamBodyAngleY');
  add('EyeOpenLeft', 'ParamEyeLOpen'); add('EyeOpenRight', 'ParamEyeROpen');
  add('EyeX', 'ParamEyeBallX'); add('EyeY', 'ParamEyeBallY');
  add('MouthOpen', 'ParamMouthOpenY'); add('MouthSmile', 'ParamMouthForm');
  add('BrowLeftY', 'ParamBrowLY'); add('BrowRightY', 'ParamBrowRY');
  add('MouthSmile', 'ParamCheek', [0, 1]);
  // VBridger-style extras (ids differ between riggers, so match by name)
  add('MouthFunnel', find(/funnel/i));
  add('MouthPuckerWiden', find(/pucker|widen/i));
  add('MouthPressLipOpen', find(/press|lip.?open/i));
  add('MouthShrug', find(/shrug/i));
  add('MouthX', find(/mouth.?x\b|mouthx/i));
  add('JawOpen', find(/jaw/i));
  add('CheekPuff', find(/puff/i));
  add('TongueOut', find(/tongue/i));
  add('EyeSquintLeft', find(/squint.*l\b|squint.?l|l.?squint/i));
  add('EyeSquintRight', find(/squint.*r\b|squint.?r|r.?squint/i));
  add('BrowInnerUp', find(/inner/i));
  add('BrowAngryLeft', find(/brow.*(angry|form).*l\b|browlform/i));
  add('BrowAngryRight', find(/brow.*(angry|form).*r\b|browrform/i));
  return rows;
}

// landmark index sets for the camera overlay
const EYE_L = [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246];
const EYE_R = [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466];
const LIPS = [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0, 37, 39, 40, 185];
const BROWS = [70, 63, 105, 66, 107, 336, 296, 334, 293, 300];

export class FaceTracker {
  video: HTMLVideoElement;
  overlay: HTMLCanvasElement;
  inner: HTMLElement; // video + overlay, transformed to focus on the face
  wrap: HTMLElement;
  private lm: any = null;
  private vision: any = null;
  private files: any = null;
  private lastRaw: Record<string, number> = {};
  private base: Record<string, number> = {}; // neutral face, subtracted from mouth/cheek/brow shapes
  private gaze0 = { x: 0, y: 0 };
  // our own detectors (MediaPipe has no tongue and a weak cheek puff)
  private probe = document.createElement('canvas');
  private extra = { puff: 0, tongue: 0 }; // raw, before neutral and gain
  private extra0 = { puff: 0, tongue: 0 };
  private teaching: { key: 'puff' | 'tongue'; until: number; max: number; done: (gain: number) => void } | null = null;
  private rawGaze = { x: 0, y: 0 };
  private stream: MediaStream | null = null;
  private lastTime = -1;
  private neutral = { yaw: 0, pitch: 0, roll: 0 };
  private raw = { yaw: 0, pitch: 0, roll: 0 };
  private eyeCal = { l: { lo: 0.08, hi: 0.55 }, r: { lo: 0.08, hi: 0.55 } };
  private focus = { s: 1, x: 0, y: 0 };
  running = false;
  source: 'camera' | 'ifm' = 'camera';
  // iFacialMocap through the Termux bridge
  private ws: WebSocket | null = null;
  private ifmPacket: string | null = null;
  ifmInfo = { connected: false, ips: [] as string[], rate: 0, count: 0, t0: 0, last: 0 };
  faceFound = false;
  inputs: Record<string, number> = {};
  outputs = new Map<string, number>(); // param id -> value
  rows: MapRow[] = [];
  settings: TrackSettings = { mirror: true, swapEyes: false, flipX: false, flipY: false, flipZ: false, linkEyes: true, focus: true, smooth: 0.45, lockGaze: true, eyeContact: 0.5, puffGain: 8, tongueGain: 6 };

  constructor() {
    this.video = document.createElement('video');
    this.video.playsInline = true; this.video.muted = true;
    this.overlay = document.createElement('canvas');
    this.inner = document.createElement('div'); this.inner.className = 'cam-inner';
    this.inner.append(this.video, this.overlay);
    this.wrap = document.createElement('div'); this.wrap.className = 'cam';
    this.wrap.append(this.inner);
  }

  async start(onStatus: (s: string) => void) {
    onStatus('Loading face model…');
    if (!this.lm) await this.createLandmarker();
    onStatus('Opening camera…');
    this.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
    this.video.srcObject = this.stream;
    await this.video.play();
    this.running = true;
    onStatus('Tracking');
  }

  private async createLandmarker() {
    if (!this.vision) this.vision = await dynImport(`${VISION}/vision_bundle.mjs`);
    if (!this.files) this.files = await this.vision.FilesetResolver.forVisionTasks(`${VISION}/wasm`);
    const opts = (delegate: string) => ({
      baseOptions: { modelAssetPath: MODEL, delegate },
      runningMode: 'VIDEO', numFaces: 1,
      minFaceDetectionConfidence: 0.6, minFacePresenceConfidence: 0.6, minTrackingConfidence: 0.6,
      outputFaceBlendshapes: true, outputFacialTransformationMatrixes: true,
    });
    try { this.lm = await this.vision.FaceLandmarker.createFromOptions(this.files, opts('GPU')); }
    catch { this.lm = await this.vision.FaceLandmarker.createFromOptions(this.files, opts('CPU')); }
  }

  /** Throw away the tracker's memory of the face (fixes lines stuck in the wrong place). */
  async reset() {
    const old = this.lm;
    this.lm = null;
    try { old?.close(); } catch { /* ignore */ }
    this.inputs = {}; this.lastRaw = {}; this.base = {};
    this.eyeCal = { l: { lo: 0.08, hi: 0.55 }, r: { lo: 0.08, hi: 0.55 } };
    this.lastTime = -1;
    await this.createLandmarker();
  }

  stop() {
    this.running = false;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
    this.overlay.getContext('2d')?.clearRect(0, 0, this.overlay.width, this.overlay.height);
  }

  /** Look at the camera with a relaxed face, then call this. */
  calibrate() {
    this.extra0 = { ...this.extra };
    this.neutral = { ...this.raw };
    this.gaze0 = { ...this.rawGaze };
    this.base = { ...this.lastRaw };
    this.eyeCal = { l: { lo: 0.08, hi: 0.55 }, r: { lo: 0.08, hi: 0.55 } };
  }

  /** Call every frame; fills model.tracking from the mapping table. */
  step(model: DeskModel | null) {
    if (this.source === 'ifm') {
      if (!this.running) return;
      if (this.ifmPacket) { const p = this.ifmPacket; this.ifmPacket = null; this.fromIfm(p); }
      if (performance.now() - this.ifmInfo.last > 1500) { this.ifmInfo.rate = 0; this.faceFound = false; }
      if (model) this.apply(model);
      return;
    }
    if (!model || !this.running || !this.lm) return;
    if (this.video.readyState >= 2 && this.video.currentTime !== this.lastTime) {
      this.lastTime = this.video.currentTime;
      const res = this.lm.detectForVideo(this.video, performance.now());
      const bs = res.faceBlendshapes?.[0]?.categories;
      const mat = res.facialTransformationMatrixes?.[0]?.data;
      const pts = res.faceLandmarks?.[0];
      this.faceFound = !!(bs && mat);
      this.drawOverlay(pts);
      if (this.faceFound && pts) this.measureExtra(pts);
      if (this.faceFound) this.compute(bs, mat);
    }
    this.apply(model);
  }

  private compute(bs: any[], mat: number[]) {
    const raw: Record<string, number> = {};
    for (const c of bs) raw[c.categoryName] = c.score;
    const deg = 180 / Math.PI;
    this.core(raw, Math.atan2(mat[8], mat[10]) * deg, Math.asin(Math.max(-1, Math.min(1, mat[9]))) * deg, Math.atan2(mat[1], mat[0]) * deg, false);
  }

  /** iFacialMocap v2 text: "name&0-100|...|=head#rx,ry,rz,tx,ty,tz|rightEye#x,y,z|leftEye#x,y,z|" */
  private fromIfm(text: string) {
    const raw: Record<string, number> = {};
    let rx = 0, ry = 0, rz = 0;
    for (const part0 of text.split('|')) {
      const part = part0.trim();
      if (!part) continue;
      if (part.startsWith('=head#')) {
        const c = part.slice(6).split(',').map(Number);
        rx = c[0] || 0; ry = c[1] || 0; rz = c[2] || 0;
      } else if (!part.includes('#') && (part.includes('&') || /-\d/.test(part))) {
        const k = part.includes('&') ? part.indexOf('&') : part.lastIndexOf('-');
        let name = part.slice(0, k);
        const v = parseFloat(part.slice(k + 1)) / 100;
        if (name.endsWith('_L')) name = name.slice(0, -2) + 'Left';
        else if (name.endsWith('_R')) name = name.slice(0, -2) + 'Right';
        if (!isNaN(v)) raw[name] = v;
      }
    }
    if (!Object.keys(raw).length) return;
    this.faceFound = true;
    const i = this.ifmInfo;
    i.count++;
    const now = performance.now();
    i.last = now;
    if (now - i.t0 > 1000) { i.rate = Math.round((i.count * 1000) / (now - i.t0 || 1)); i.count = 0; i.t0 = now; }
    // ARKit: +y turns to the person's left (same as the camera path), +x looks down
    this.core(raw, ry, -rx, rz, true);
  }

  connectIfm(address: string, ipadIp: string, onStatus: (s: string) => void) {
    this.disconnectIfm();
    this.source = 'ifm';
    let ws: WebSocket;
    try { ws = new WebSocket(`ws://${address}`); }
    catch (e: any) { onStatus(`Cannot open ws://${address}: ${e.message || e}`); return; }
    this.ws = ws;
    onStatus('Connecting to the bridge…');
    ws.onopen = () => {
      this.ifmInfo.connected = true; this.running = true;
      ws.send(JSON.stringify({ cmd: 'start', ip: ipadIp }));
      onStatus(ipadIp ? `Bridge connected. Asking ${ipadIp} for face data…` : 'Bridge connected. Waiting for iFacialMocap…');
    };
    ws.onmessage = (e) => {
      const t = typeof e.data === 'string' ? e.data : '';
      if (t.startsWith('{')) { try { const j = JSON.parse(t); if (j.ips) this.ifmInfo.ips = j.ips; } catch { /* not json */ } return; }
      this.ifmPacket = t;
    };
    ws.onerror = () => onStatus(`No bridge at ${address}. Is the bridge running in Termux?`);
    ws.onclose = () => {
      if (this.ws === ws) { this.ws = null; this.running = false; this.ifmInfo.connected = false; this.faceFound = false; onStatus('Bridge disconnected'); }
    };
  }

  disconnectIfm() {
    const ws = this.ws;
    this.ws = null;
    if (ws) { try { ws.close(); } catch { /* ignore */ } }
    this.ifmInfo.connected = false;
    if (this.source === 'ifm') { this.running = false; this.faceFound = false; }
  }

  private core(rawIn: Record<string, number>, yaw: number, pitch: number, roll: number, arkit: boolean) {
    const b: Record<string, number> = {};
    for (const [name, score] of Object.entries(rawIn)) {
      this.lastRaw[name] = score;
      const b0 = /^eye(Blink|Look)/.test(name) ? 0 : Math.min(0.8, this.base[name] ?? 0);
      b[name] = clamp((score - b0) / (1 - b0), 0, 1);
    }
    const s = this.settings;
    this.raw.yaw = yaw; this.raw.pitch = pitch; this.raw.roll = roll;
    const m = s.mirror ? -1 : 1;
    const swap = s.mirror !== s.swapEyes; // model's left eye = person's right eye in mirror view
    const L = (a: string) => b[(swap ? a + 'Right' : a + 'Left')] ?? 0;
    const R = (a: string) => b[(swap ? a + 'Left' : a + 'Right')] ?? 0;

    // eyes: each eye learns its own open/closed range so half-closed lids still read right
    const eye = (score: number, cal: { lo: number; hi: number }) => {
      if (score < cal.lo) cal.lo = score; else cal.lo += (score - cal.lo) * 0.002;
      if (score > cal.hi) cal.hi = score; else cal.hi -= (cal.hi - score) * 0.0004;
      cal.hi = Math.max(cal.hi, cal.lo + 0.3);
      const t = (score - cal.lo) / (cal.hi - cal.lo);
      return 1 - clamp((t - 0.15) / 0.65, 0, 1);
    };
    let eL = eye(L('eyeBlink'), this.eyeCal.l), eR = eye(R('eyeBlink'), this.eyeCal.r);
    if (s.linkEyes && Math.abs(eL - eR) < 0.3) { const a = (eL + eR) / 2; eL = a; eR = a; }

    const smile = ((b.mouthSmileLeft ?? 0) + (b.mouthSmileRight ?? 0)) / 2;
    const frown = ((b.mouthFrownLeft ?? 0) + (b.mouthFrownRight ?? 0)) / 2;
    const gazeX = (((b.eyeLookOutLeft ?? 0) - (b.eyeLookInLeft ?? 0)) + ((b.eyeLookInRight ?? 0) - (b.eyeLookOutRight ?? 0))) / 2;
    const gazeY = (((b.eyeLookUpLeft ?? 0) + (b.eyeLookUpRight ?? 0)) - ((b.eyeLookDownLeft ?? 0) + (b.eyeLookDownRight ?? 0))) / 2;
    const jaw = b.jawOpen ?? 0;
    const press = ((b.mouthPressLeft ?? 0) + (b.mouthPressRight ?? 0)) / 2;
    const upperUp = ((b.mouthUpperUpLeft ?? 0) + (b.mouthUpperUpRight ?? 0)) / 2;
    const lowerDown = ((b.mouthLowerDownLeft ?? 0) + (b.mouthLowerDownRight ?? 0)) / 2;
    const stretch = ((b.mouthStretchLeft ?? 0) + (b.mouthStretchRight ?? 0)) / 2;

    // gaze relative to "looking at the camera" captured at Set neutral
    this.rawGaze = { x: gazeX, y: gazeY };
    const yawN = (this.raw.yaw - this.neutral.yaw) * m * (s.flipX ? -1 : 1);
    const pitchN = (this.raw.pitch - this.neutral.pitch) * (s.flipY ? -1 : 1);
    let eyeX = clamp((gazeX - this.gaze0.x) * m * 1.8, -1, 1);
    let eyeY = clamp((gazeY - this.gaze0.y) * 1.8, -1, 1);
    if (s.lockGaze) {
      // eyes stay on the camera: when the head turns, they turn back by "eye contact"
      eyeX = clamp((-yawN / 30) * s.eyeContact, -1, 1);
      eyeY = clamp((-pitchN / 30) * s.eyeContact, -1, 1);
    }
    const v: Record<string, number> = {
      FaceAngleX: yawN,
      FaceAngleY: pitchN,
      FaceAngleZ: (this.raw.roll - this.neutral.roll) * m * (s.flipZ ? -1 : 1),
      EyeOpenLeft: eL, EyeOpenRight: eR,
      EyeX: eyeX, EyeY: eyeY,
      EyeSquintLeft: L('eyeSquint'), EyeSquintRight: R('eyeSquint'),
      MouthOpen: clamp(jaw * 1.6 - (b.mouthClose ?? 0) * 0.8 + lowerDown * 0.3, 0, 1),
      MouthSmile: clamp((smile - frown) * 1.8, -1, 1),
      JawOpen: clamp(jaw * 1.4, 0, 1),
      MouthX: clamp(((b.mouthRight ?? 0) - (b.mouthLeft ?? 0)) * 2 * m, -1, 1),
      MouthFunnel: clamp((b.mouthFunnel ?? 0) * 1.6, 0, 1),
      MouthPuckerWiden: clamp((stretch + smile * 0.4) * 2 - ((b.mouthPucker ?? 0) * 2.2 + (b.mouthFunnel ?? 0) * 0.6), -1, 1),
      MouthPressLipOpen: clamp((upperUp + lowerDown) * 1.8 - press * 2.5 - (b.mouthRollLower ?? 0) - (b.mouthRollUpper ?? 0), -1, 1),
      MouthShrug: clamp(((b.mouthShrugUpper ?? 0) + (b.mouthShrugLower ?? 0)) * 1.6, 0, 1),
      // ARKit (iFacialMocap) measures these itself; the web camera needs our own detectors
      CheekPuff: arkit ? clamp((b.cheekPuff ?? 0) * 1.6, 0, 1) : clamp(Math.max((b.cheekPuff ?? 0) * 5, (this.extra.puff - this.extra0.puff) * s.puffGain) - jaw * 2, 0, 1),
      TongueOut: arkit ? clamp((b.tongueOut ?? 0) * 1.4, 0, 1) : clamp((this.extra.tongue - this.extra0.tongue) * s.tongueGain, 0, 1),
      BrowLeftY: clamp((b.browInnerUp ?? 0) * 0.6 + L('browOuterUp') - L('browDown'), -1, 1),
      BrowRightY: clamp((b.browInnerUp ?? 0) * 0.6 + R('browOuterUp') - R('browDown'), -1, 1),
      BrowInnerUp: b.browInnerUp ?? 0,
      BrowAngryLeft: L('browDown'), BrowAngryRight: R('browDown'),
    };
    for (const name of BLENDSHAPES) v['bs:' + name] = b[name] ?? 0;
    const k = s.smooth;
    for (const [name, val] of Object.entries(v)) {
      const prev = this.inputs[name];
      // eyes react faster than the head so blinks are not swallowed by smoothing
      const kk = name.startsWith('EyeOpen') ? k * 0.35 : k;
      this.inputs[name] = prev === undefined ? val : prev * kk + val * (1 - kk);
    }
  }

  /**
   * Cheek puff: cheeks push the face outline out, so the face gets wider at cheek height
   * compared with the distance between the eyes.
   * Tongue out: the skin just under the lower lip turns tongue-pink.
   */
  private measureExtra(pts: { x: number; y: number }[]) {
    const W = this.video.videoWidth, H = this.video.videoHeight;
    const P = (i: number) => ({ x: pts[i].x * W, y: pts[i].y * H });
    const d = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
    const eyes = d(P(33), P(263));
    if (eyes < 4) return;
    const cheeks = (d(P(234), P(454)) + d(P(50), P(280)) * 0.6) / eyes;
    this.extra.puff = this.extra.puff * 0.5 + cheeks * 0.5;

    // patch between lower lip and chin
    const lip = P(17), chin = P(152), mouthW = d(P(61), P(291));
    const cx = lip.x + (chin.x - lip.x) * 0.28, cy = lip.y + (chin.y - lip.y) * 0.28;
    const r = Math.max(4, mouthW * 0.22);
    const c = this.probe;
    c.width = 16; c.height = 16;
    const ctx = c.getContext('2d', { willReadFrequently: true })!;
    try {
      ctx.drawImage(this.video, cx - r, cy - r, r * 2, r * 2, 0, 0, 16, 16);
      const px = ctx.getImageData(0, 0, 16, 16).data;
      let red = 0;
      for (let i = 0; i < px.length; i += 4) red += (px[i] - px[i + 1]) / (px[i] + px[i + 1] + px[i + 2] + 1);
      red /= px.length / 4;
      this.extra.tongue = this.extra.tongue * 0.5 + red * 0.5;
    } catch { /* video not ready */ }

    const t = this.teaching;
    if (t) {
      const v = t.key === 'puff' ? this.extra.puff - this.extra0.puff : this.extra.tongue - this.extra0.tongue;
      if (v > t.max) t.max = v;
      if (performance.now() > t.until) {
        this.teaching = null;
        t.done(t.max > 0.003 ? 0.85 / t.max : 0);
      }
    }
  }

  /** Hold the pose for 2.5 s; the strongest reading becomes "fully on". */
  teach(key: 'puff' | 'tongue'): Promise<number> {
    return new Promise((res) => {
      this.teaching = { key, until: performance.now() + 2500, max: 0, done: (gain) => {
        if (gain > 0) { if (key === 'puff') this.settings.puffGain = gain; else this.settings.tongueGain = gain; }
        res(gain);
      } };
    });
  }

  private apply(model: DeskModel) {
    const map = new Map<number, number>();
    this.outputs.clear();
    for (const r of this.rows) {
      const x = this.inputs[r.input];
      if (x === undefined) continue;
      const i = model.paramIndex(r.param);
      if (i < 0) continue;
      const t = r.inMax === r.inMin ? 0 : (x - r.inMin) / (r.inMax - r.inMin);
      const lo = Math.min(r.outMin, r.outMax), hi = Math.max(r.outMin, r.outMax);
      const out = clamp(r.outMin + t * (r.outMax - r.outMin), lo, hi);
      map.set(i, out);
      this.outputs.set(r.param, out);
    }
    model.tracking = map.size ? map : null;
  }

  private drawOverlay(pts: { x: number; y: number }[] | undefined) {
    const c = this.overlay, v = this.video;
    if (c.width !== v.videoWidth) { c.width = v.videoWidth; c.height = v.videoHeight; }
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, c.width, c.height);
    const s = this.settings;
    let target = { s: 1, x: 0, y: 0 };
    if (pts) {
      const W = c.width, H = c.height;
      ctx.fillStyle = 'rgba(255,255,255,.35)';
      for (let i = 0; i < pts.length; i += 3) ctx.fillRect(pts[i].x * W - 1, pts[i].y * H - 1, 2, 2);
      const loop = (ids: number[], color: string) => {
        ctx.strokeStyle = color; ctx.lineWidth = Math.max(2, W / 320); ctx.beginPath();
        ids.forEach((id, k) => { const p = pts[id]; if (!p) return; k ? ctx.lineTo(p.x * W, p.y * H) : ctx.moveTo(p.x * W, p.y * H); });
        ctx.closePath(); ctx.stroke();
      };
      loop(EYE_L, '#f4d23c'); loop(EYE_R, '#f4d23c'); loop(LIPS, '#5fd38d');
      ctx.fillStyle = '#ff6b5e';
      for (const id of [468, 473]) { const p = pts[id]; if (p) { ctx.beginPath(); ctx.arc(p.x * W, p.y * H, Math.max(3, W / 200), 0, 7); ctx.fill(); } }
      ctx.fillStyle = '#9ad0ff';
      for (const id of BROWS) { const p = pts[id]; if (p) ctx.fillRect(p.x * W - 2, p.y * H - 2, 4, 4); }
      if (s.focus) {
        let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
        for (const p of pts) { if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y; }
        const fw = (x1 - x0) * W, fh = (y1 - y0) * H;
        const sc = Math.min(3.5, Math.max(1, 0.75 * Math.min(W / fw, H / fh)));
        target = { s: sc, x: (0.5 - (x0 + x1) / 2) * 100, y: (0.5 - (y0 + y1) / 2) * 100 };
      }
    }
    const f = this.focus;
    f.s += (target.s - f.s) * 0.12; f.x += (target.x - f.x) * 0.12; f.y += (target.y - f.y) * 0.12;
    this.inner.style.transform = `scale(${f.s}) translate(${f.x}%, ${f.y}%)${s.mirror ? ' scaleX(-1)' : ''}`;
    if (s.mirror) this.inner.style.transform = `scale(${f.s}) translate(${-f.x}%, ${f.y}%) scaleX(-1)`;
  }
}

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
