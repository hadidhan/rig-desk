// WebGL renderer for Animate projects: each layer is a small mesh (so it can bend),
// drawn with premultiplied alpha, PSD clipping via the stencil buffer, and simple blend modes.
import { Layer, Pose, Project, bendOffset, skinWeights, boneTail, drawOrder } from './rig';

const VS = `#version 300 es
in vec2 aPos; in vec2 aUv;
uniform vec4 uView; // scale x, scale y, offset x, offset y  (canvas px -> clip space)
out vec2 vUv;
void main(){ vUv = aUv; gl_Position = vec4(aPos * uView.xy + uView.zw, 0.0, 1.0); }`;
const FS = `#version 300 es
precision mediump float;
in vec2 vUv; uniform sampler2D uTex; uniform float uAlpha; uniform float uCut;
out vec4 o;
void main(){ vec4 c = texture(uTex, vUv) * uAlpha; if (c.a < uCut) discard; o = c; }`;

const N = 12; // grid cells per side

export class AnimRenderer {
  gl: WebGL2RenderingContext;
  private prog: WebGLProgram;
  private vbo: WebGLBuffer; private ibo: WebGLBuffer;
  private loc: { pos: number; uv: number; view: WebGLUniformLocation; alpha: WebGLUniformLocation; cut: WebGLUniformLocation };
  private tex = new Map<string, { t: WebGLTexture; w: number; h: number }>();
  private verts = new Float32Array((N + 1) * (N + 1) * 4);
  private skinCache = new Map<string, { key: string; w: { i: number[]; w: number[] }[] }>();
  private project: Project | null = null;

  constructor(public canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: true, stencil: true, preserveDrawingBuffer: false }) as WebGL2RenderingContext;
    if (!gl) throw new Error('WebGL2 is not available');
    this.gl = gl;
    const sh = (type: number, src: string) => { const s = gl.createShader(type)!; gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader'); return s; };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    this.prog = prog;
    this.loc = { pos: gl.getAttribLocation(prog, 'aPos'), uv: gl.getAttribLocation(prog, 'aUv'), view: gl.getUniformLocation(prog, 'uView')!, alpha: gl.getUniformLocation(prog, 'uAlpha')!, cut: gl.getUniformLocation(prog, 'uCut')! };
    this.vbo = gl.createBuffer()!; this.ibo = gl.createBuffer()!;
    const idx: number[] = [];
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) { const a = y * (N + 1) + x, b = a + 1, c = a + N + 1, d = c + 1; idx.push(a, b, c, b, d, c); }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(idx), gl.STATIC_DRAW);
  }

  async setImage(id: string, src: Blob | ImageBitmap) {
    const gl = this.gl;
    const bmp = src instanceof Blob ? await createImageBitmap(src, { premultiplyAlpha: 'premultiply' }) : src;
    let t = this.tex.get(id)?.t;
    if (!t) t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.tex.set(id, { t, w: bmp.width, h: bmp.height });
    if (src instanceof Blob) bmp.close();
  }

  clear() { for (const { t } of this.tex.values()) this.gl.deleteTexture(t); this.tex.clear(); }

  /** view: canvas px -> clip space. Draws the project's layers in order. */
  draw(p: Project, pose: Pose, view: { sx: number; sy: number; ox: number; oy: number }, bg: [number, number, number, number] = [0, 0, 0, 0]) {
    const gl = this.gl;
    this.project = p;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(bg[0] * bg[3], bg[1] * bg[3], bg[2] * bg[3], bg[3]);
    gl.clearStencil(0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    gl.useProgram(this.prog);
    gl.uniform4f(this.loc.view, view.sx, view.sy, view.ox, view.oy);
    gl.enable(gl.BLEND);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
    gl.enableVertexAttribArray(this.loc.pos); gl.enableVertexAttribArray(this.loc.uv);
    gl.vertexAttribPointer(this.loc.pos, 2, gl.FLOAT, false, 16, 0);
    gl.vertexAttribPointer(this.loc.uv, 2, gl.FLOAT, false, 16, 8);

    const order = drawOrder(p);
    const draws = order.filter((e) => !e.l.isGroup && e.l.kind !== 'bone');
    for (let i = 0; i < draws.length; i++) {
      const { l, clipBy } = draws[i];
      if (clipBy) continue; // drawn with the parent that clips it
      if (l.clip) continue;  // drawn with the layer below it
      const clipped = [];
      for (let j = i + 1; j < draws.length && draws[j].l.clip && !draws[j].clipBy; j++) clipped.push(draws[j].l);
      const kids = l.clipChildren ? draws.filter((e) => e.clipBy === l.id).map((e) => e.l) : [];
      if (clipped.length || kids.length) {
        // base writes the stencil where it has paint; clipped layers only draw there
        gl.enable(gl.STENCIL_TEST);
        gl.clear(gl.STENCIL_BUFFER_BIT);
        gl.stencilFunc(gl.ALWAYS, 1, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
        if (l.clipOnly) gl.colorMask(false, false, false, false);
        this.drawLayer(l, pose, 0.004);
        if (l.clipOnly) gl.colorMask(true, true, true, true);
        gl.stencilFunc(gl.EQUAL, 1, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
        for (const c of [...kids, ...clipped]) this.drawLayer(c, pose, 0);
        gl.disable(gl.STENCIL_TEST);
      } else if (!l.clipOnly) this.drawLayer(l, pose, 0);
    }
  }

  private drawLayer(l: Layer, pose: Pose, cut: number) {
    const gl = this.gl;
    const tex = this.tex.get(l.id);
    const a = pose.alpha.get(l.id) ?? 0;
    if (!tex || a <= 0.001) {
      if (cut > 0 && tex) { /* still need stencil for clipped children of a hidden base: nothing to clip to */ }
      return;
    }
    const m = pose.world.get(l.id)!;
    const bends = pose.bend.get(l.id);
    const v = this.verts;
    let k = 0;
    // mesh bound to bones: every vertex follows its weighted bones (linear blend skinning)
    const bones = l.skin?.length && this.project ? l.skin.map((id) => this.project!.layers.find((x) => x.id === id)).filter(Boolean) as Layer[] : [];
    if (bones.length) {
      const key = `${l.x},${l.y},${l.w},${l.h}|` + bones.map((b) => { const t2 = boneTail(b); return `${b.id}:${b.pivot.x},${b.pivot.y},${t2.x},${t2.y}`; }).join(';');
      let c = this.skinCache.get(l.id);
      if (!c || c.key !== key) { c = { key, w: skinWeights(l, bones, N) }; this.skinCache.set(l.id, c); }
      const mats = bones.map((b) => pose.world.get(b.id)!);
      let vi = 0;
      for (let gy = 0; gy <= N; gy++) for (let gx = 0; gx <= N; gx++, vi++) {
        const u = gx / N, w = gy / N;
        const x = l.x + u * l.w, y = l.y + w * l.h;
        let ox = 0, oy = 0;
        const sw = c.w[vi];
        for (let j = 0; j < sw.i.length; j++) { const mm = mats[sw.i[j]]; ox += sw.w[j] * (mm[0] * x + mm[2] * y + mm[4]); oy += sw.w[j] * (mm[1] * x + mm[3] * y + mm[5]); }
        v[k++] = ox; v[k++] = oy; v[k++] = u; v[k++] = w;
      }
    } else
    for (let gy = 0; gy <= N; gy++) for (let gx = 0; gx <= N; gx++) {
      const u = gx / N, w = gy / N;
      let x = l.x + u * l.w, y = l.y + w * l.h;
      if (bends) {
        const b0 = bends[0];
        // distance from the root along the bend direction (0 root … 1 tip)
        const d = b0.dir.y !== 0
          ? (b0.dir.y > 0 ? (y - l.pivot.y) : (l.pivot.y - y)) / Math.max(1, b0.dir.y > 0 ? l.y + l.h - l.pivot.y : l.pivot.y - l.y)
          : (b0.dir.x > 0 ? (x - l.pivot.x) : (l.pivot.x - x)) / Math.max(1, b0.dir.x > 0 ? l.x + l.w - l.pivot.x : l.pivot.x - l.x);
        const off = bendOffset(bends, Math.max(0, Math.min(1, d)));
        if (b0.dir.y !== 0) x += off; else y += off;
      }
      v[k++] = m[0] * x + m[2] * y + m[4];
      v[k++] = m[1] * x + m[3] * y + m[5];
      v[k++] = u; v[k++] = w;
    }
    if (l.sheet) {
      // show one frame of a sprite sheet: remap the texture coordinates
      const fi = pose.frame?.get(l.id) ?? 0, hN = Math.max(1, l.sheet.h), vN = Math.max(1, l.sheet.v);
      const fx = fi % hN, fy = Math.floor(fi / hN) % vN;
      for (let i = 2; i < k; i += 4) { v[i] = (fx + v[i]) / hN; v[i + 1] = (fy + v[i + 1]) / vN; }
    }
    gl.bufferData(gl.ARRAY_BUFFER, v, gl.STREAM_DRAW);
    gl.bindTexture(gl.TEXTURE_2D, tex.t);
    gl.uniform1f(this.loc.alpha, a);
    gl.uniform1f(this.loc.cut, cut);
    switch (l.blend) {
      case 'multiply': gl.blendFunc(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA); break;
      case 'screen': gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_COLOR); break;
      case 'add': gl.blendFunc(gl.ONE, gl.ONE); break;
      default: gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }
    gl.drawElements(gl.TRIANGLES, N * N * 6, gl.UNSIGNED_SHORT, 0);
  }
}
