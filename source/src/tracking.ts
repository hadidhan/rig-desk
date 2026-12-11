// Face tracking with MediaPipe Face Landmarker (runs on-device; video never leaves the tablet).
// Maps ARKit-style blendshapes + head pose onto the standard Live2D parameters.
import type { DeskModel } from './model';

const VISION = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.35';
const MODEL = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
const dynImport = new Function('u', 'return import(u)') as (u: string) => Promise<any>;

export interface TrackSettings {
  mirror: boolean; swapEyes: boolean; flipX: boolean; flipY: boolean; flipZ: boolean;
  smooth: number; // 0..0.9
  headGain: number; mouthGain: number; eyeGain: number;
}

export class FaceTracker {
  video: HTMLVideoElement;
  private lm: any = null;
  private stream: MediaStream | null = null;
  private lastTime = -1;
  private values = new Map<string, number>();
  private neutral = { yaw: 0, pitch: 0, roll: 0 };
  private raw = { yaw: 0, pitch: 0, roll: 0 };
  running = false;
  faceFound = false;
  settings: TrackSettings = { mirror: true, swapEyes: false, flipX: false, flipY: false, flipZ: false, smooth: 0.5, headGain: 1, mouthGain: 1, eyeGain: 1 };

  constructor(video: HTMLVideoElement) { this.video = video; }

  async start(onStatus: (s: string) => void) {
    onStatus('Loading face model…');
    if (!this.lm) {
      const vision = await dynImport(`${VISION}/vision_bundle.mjs`);
      const files = await vision.FilesetResolver.forVisionTasks(`${VISION}/wasm`);
      const opts = (delegate: string) => ({
        baseOptions: { modelAssetPath: MODEL, delegate },
        runningMode: 'VIDEO', numFaces: 1,
        outputFaceBlendshapes: true, outputFacialTransformationMatrixes: true,
      });
      try { this.lm = await vision.FaceLandmarker.createFromOptions(files, opts('GPU')); }
      catch { this.lm = await vision.FaceLandmarker.createFromOptions(files, opts('CPU')); }
    }
    onStatus('Opening camera…');
    this.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
    this.video.srcObject = this.stream;
    await this.video.play();
    this.running = true;
    onStatus('Tracking');
  }

  stop() {
    this.running = false;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
  }

  calibrate() { this.neutral = { ...this.raw }; }

  /** Call every frame; fills model.tracking. */
  step(model: DeskModel | null) {
    if (!this.running || !this.lm || !model) return;
    if (this.video.readyState < 2 || this.video.currentTime === this.lastTime) { this.apply(model); return; }
    this.lastTime = this.video.currentTime;
    const res = this.lm.detectForVideo(this.video, performance.now());
    const bs = res.faceBlendshapes?.[0]?.categories;
    const mat = res.facialTransformationMatrixes?.[0]?.data;
    this.faceFound = !!(bs && mat);
    if (!this.faceFound) { this.apply(model); return; }
    const b: Record<string, number> = {};
    for (const c of bs) b[c.categoryName] = c.score;
    const s = this.settings;
    const deg = 180 / Math.PI;
    // rotation part of the column-major 4x4
    this.raw.yaw = Math.atan2(mat[8], mat[10]) * deg;
    this.raw.pitch = Math.asin(Math.max(-1, Math.min(1, mat[9]))) * deg;
    this.raw.roll = Math.atan2(mat[1], mat[0]) * deg;
    const m = s.mirror ? -1 : 1;
    const yaw = (this.raw.yaw - this.neutral.yaw) * m * (s.flipX ? -1 : 1) * s.headGain;
    const pitch = (this.raw.pitch - this.neutral.pitch) * (s.flipY ? -1 : 1) * s.headGain;
    const roll = (this.raw.roll - this.neutral.roll) * m * (s.flipZ ? -1 : 1) * s.headGain;

    // eyes: MediaPipe names follow the person; swap if your model winks the wrong eye
    let eyeA = b.eyeBlinkLeft ?? 0, eyeB = b.eyeBlinkRight ?? 0;
    if (s.mirror !== s.swapEyes) [eyeA, eyeB] = [eyeB, eyeA];
    const open = (v: number) => clamp((0.72 - v) / (0.5 / s.eyeGain), 0, 1);
    const smile = ((b.mouthSmileLeft ?? 0) + (b.mouthSmileRight ?? 0)) / 2;
    const frown = ((b.mouthFrownLeft ?? 0) + (b.mouthFrownRight ?? 0)) / 2;
    const gazeX = (((b.eyeLookOutLeft ?? 0) - (b.eyeLookInLeft ?? 0)) + ((b.eyeLookInRight ?? 0) - (b.eyeLookOutRight ?? 0))) / 2;
    const gazeY = (((b.eyeLookUpLeft ?? 0) + (b.eyeLookUpRight ?? 0)) - ((b.eyeLookDownLeft ?? 0) + (b.eyeLookDownRight ?? 0))) / 2;
    let browA = (b.browInnerUp ?? 0) * 0.6 + (b.browOuterUpLeft ?? 0) - (b.browDownLeft ?? 0);
    let browB = (b.browInnerUp ?? 0) * 0.6 + (b.browOuterUpRight ?? 0) - (b.browDownRight ?? 0);
    if (s.mirror !== s.swapEyes) [browA, browB] = [browB, browA];

    const target: Record<string, number> = {
      ParamAngleX: clamp(yaw, -30, 30), ParamAngleY: clamp(pitch, -30, 30), ParamAngleZ: clamp(roll, -30, 30),
      ParamBodyAngleX: clamp(yaw * 0.35, -10, 10), ParamBodyAngleZ: clamp(roll * 0.3, -10, 10),
      ParamEyeLOpen: open(eyeA), ParamEyeROpen: open(eyeB),
      ParamEyeBallX: clamp(gazeX * -m * 1.6, -1, 1), ParamEyeBallY: clamp(gazeY * 1.6, -1, 1),
      ParamMouthOpenY: clamp((b.jawOpen ?? 0) * 1.7 * s.mouthGain, 0, 1),
      ParamMouthForm: clamp((smile - frown) * 1.8, -1, 1),
      ParamBrowLY: clamp(browA, -1, 1), ParamBrowRY: clamp(browB, -1, 1),
      ParamCheek: clamp(smile * 1.2, 0, 1),
    };
    const k = s.smooth;
    for (const [id, v] of Object.entries(target)) {
      const prev = this.values.get(id);
      this.values.set(id, prev === undefined ? v : prev * k + v * (1 - k));
    }
    this.apply(model);
  }

  private apply(model: DeskModel) {
    const map = new Map<number, number>();
    for (const [id, v] of this.values) {
      const i = model.paramIndex(id);
      if (i >= 0) map.set(i, v);
    }
    model.tracking = map.size ? map : null;
  }
}

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
