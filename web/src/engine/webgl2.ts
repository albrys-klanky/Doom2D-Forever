// WebGL2 batched immediate-mode renderer implementing d2df_web.gl_* host imports

const CMD_VIEWPORT = 1;
const CMD_SCISSOR = 2;
const CMD_CLEAR_COLOR = 3;
const CMD_CLEAR = 4;
const CMD_ENABLE = 5;
const CMD_BLEND_FUNC = 6;
const CMD_ALPHA_FUNC = 7;
const CMD_BIND_TEXTURE = 8;
const CMD_BIND_FBO = 9;
const CMD_STENCIL_MASK = 10;
const CMD_STENCIL_FUNC = 11;
const CMD_STENCIL_OP = 12;
const CMD_COLOR_MASK = 13;
const CMD_POINT_SIZE = 14;
const CMD_LINE_WIDTH = 15;
const CMD_SET_MVP = 16;
const CMD_DRAW_TRIS = 17;
const CMD_DRAW_LINES = 18;
const CMD_DRAW_POINTS = 19;
const CMD_TEX_PARAM = 20;

const GL_DEPTH_TEST = 0x0b71;
const GL_SCISSOR_TEST = 0x0c11;
const GL_BLEND = 0x0be2;
const GL_TEXTURE_2D = 0x0de1;
const GL_ALPHA_TEST = 0x0bc0;
const GL_STENCIL_TEST = 0x0b90;
const GL_RGB = 0x1907;
const GL_CLAMP = 0x2900;
const GL_DEPTH_STENCIL_OES = 0x84f9;

const IDENTITY_MVP = new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]);

// Full-screen NDC quad (6 vertices x 20 bytes) for synchronous captureCanvasPng re-blit:
// x(f32), y(f32), u(f32), v(f32), rgba(u32 = 0xffffffff)
function buildFullscreenBlitVerts(): Uint8Array {
  const buf = new ArrayBuffer(6 * 20);
  const dv = new DataView(buf);
  const verts: [number, number, number, number][] = [
    [-1, 1, 0, 1],
    [-1, -1, 0, 0],
    [1, -1, 1, 0],
    [-1, 1, 0, 1],
    [1, -1, 1, 0],
    [1, 1, 1, 1],
  ];
  for (let i = 0; i < verts.length; i++) {
    const off = i * 20;
    const [x, y, u, v] = verts[i];
    dv.setFloat32(off, x, true);
    dv.setFloat32(off + 4, y, true);
    dv.setFloat32(off + 8, u, true);
    dv.setFloat32(off + 12, v, true);
    dv.setUint32(off + 16, 0xffffffff, true);
  }
  return new Uint8Array(buf);
}

const FULLSCREEN_BLIT_VERTS = buildFullscreenBlitVerts();

const VERT_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aPos;
layout(location = 1) in vec2 aUv;
layout(location = 2) in vec4 aColor;

uniform mat4 uMVP;
uniform float uPointSize;

out vec2 vUv;
out vec4 vColor;

void main() {
  gl_Position = uMVP * vec4(aPos, 0.0, 1.0);
  gl_PointSize = uPointSize;
  vUv = aUv;
  vColor = aColor;
}
`;

const FRAG_SHADER = `#version 300 es
precision highp float;

in vec2 vUv;
in vec4 vColor;

uniform sampler2D uTex;
uniform int uUseTex;
uniform int uAlphaTest;
uniform int uAlphaFunc;
uniform float uAlphaRef;

out vec4 fragColor;

bool passAlpha(float a) {
  if (uAlphaFunc == 0x0200) return false;         // GL_NEVER
  if (uAlphaFunc == 0x0201) return a < uAlphaRef; // GL_LESS
  if (uAlphaFunc == 0x0202) return a == uAlphaRef;// GL_EQUAL
  if (uAlphaFunc == 0x0203) return a <= uAlphaRef;// GL_LEQUAL
  if (uAlphaFunc == 0x0204) return a > uAlphaRef; // GL_GREATER
  if (uAlphaFunc == 0x0205) return a != uAlphaRef;// GL_NOTEQUAL
  if (uAlphaFunc == 0x0206) return a >= uAlphaRef;// GL_GEQUAL
  return true;                                     // GL_ALWAYS
}

void main() {
  vec4 col = vColor;
  if (uUseTex != 0) {
    col *= texture(uTex, vUv);
  }
  if (uAlphaTest != 0 && !passAlpha(col.a)) {
    discard;
  }
  fragColor = col;
}
`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error('WebGL2 createShader failed');
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) ?? 'unknown shader error';
    gl.deleteShader(sh);
    throw new Error(`WebGL2 shader compile failed: ${log}`);
  }
  return sh;
}

function expandRgbToRgba(src: Uint8Array, pixelCount: number): Uint8Array {
  const out = new Uint8Array(pixelCount * 4);
  for (let i = 0, s = 0, d = 0; i < pixelCount; i++, s += 3, d += 4) {
    out[d] = src[s];
    out[d + 1] = src[s + 1];
    out[d + 2] = src[s + 2];
    out[d + 3] = 255;
  }
  return out;
}

export interface WebGL2HostOptions {
  onContextLost?: () => void;
  onContextRestored?: () => void;
}

export class WebGL2Host {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private memory: WebAssembly.Memory | null = null;
  private onContextLost?: () => void;
  private onContextRestored?: () => void;
  private contextLost = false;
  private listenersAttached = false;
  private boundHandleContextLost: (e: Event) => void;
  private boundHandleContextRestored: () => void;

  private program: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private vbo: WebGLBuffer | null = null;

  private uMVP: WebGLUniformLocation | null = null;
  private uPointSize: WebGLUniformLocation | null = null;
  private uTex: WebGLUniformLocation | null = null;
  private uUseTex: WebGLUniformLocation | null = null;
  private uAlphaTest: WebGLUniformLocation | null = null;
  private uAlphaFunc: WebGLUniformLocation | null = null;
  private uAlphaRef: WebGLUniformLocation | null = null;

  private textures = new Map<number, WebGLTexture>();
  private fbos = new Map<number, WebGLFramebuffer>();
  private rbos = new Map<number, WebGLRenderbuffer>();
  private fboAttachments = new Map<number, Map<number, number>>();

  private tex2DEnabled = false;
  private alphaTestEnabled = false;
  private blendEnabled = false;
  private scissorEnabled = false;
  private stencilEnabled = false;
  private depthEnabled = false;
  private colorMaskState: [boolean, boolean, boolean, boolean] = [true, true, true, true];
  private viewportState: [number, number, number, number] = [0, 0, 640, 480];
  private scissorState: [number, number, number, number] = [0, 0, 640, 480];

  private alphaFunc = 0x0207; // GL_ALWAYS
  private alphaRef = 0.0;
  private pointSize = 1.0;
  private boundTexId = 0;
  private glBoundTexId = 0;
  private boundFboId = 0;
  private lastBlitTexId = 0;
  private mvp = new Float32Array(IDENTITY_MVP);
  private scratchF32 = new Float32Array(16);

  constructor(canvas: HTMLCanvasElement, opts: WebGL2HostOptions = {}) {
    this.canvas = canvas;
    this.onContextLost = opts.onContextLost;
    this.onContextRestored = opts.onContextRestored;
    this.boundHandleContextLost = (e: Event) => {
      e.preventDefault();
      this.contextLost = true;
      this.onContextLost?.();
    };
    this.boundHandleContextRestored = () => {
      this.contextLost = false;
      this.clearGpuObjectMirrors();
      if (this.gl && !this.isGlLost(this.gl)) {
        try {
          this.setupPipeline(this.gl);
        } catch {
          this.contextLost = true;
          return;
        }
      }
      this.onContextRestored?.();
    };
  }

  setMemory(memory: WebAssembly.Memory): void {
    this.memory = memory;
  }

  private isGlLost(gl: WebGL2RenderingContext | null): boolean {
    if (!gl || this.contextLost) return true;
    return typeof gl.isContextLost === 'function' ? gl.isContextLost() : false;
  }

  private isTexAttachedToFbo(fboId: number, texId: number): boolean {
    if (fboId === 0 || texId === 0) return false;
    const atts = this.fboAttachments.get(fboId);
    if (!atts) return false;
    for (const attachedTexId of atts.values()) {
      if (attachedTexId === texId) return true;
    }
    return false;
  }

  private isTexAttachedToAnyFbo(texId: number): boolean {
    if (texId === 0) return false;
    for (const atts of this.fboAttachments.values()) {
      for (const attachedTexId of atts.values()) {
        if (attachedTexId === texId) return true;
      }
    }
    return false;
  }

  private bindGlTexture(texId: number): void {
    const gl = this.gl;
    if (!gl) return;
    if (texId === 0) {
      if (this.glBoundTexId !== 0) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, null);
        this.glBoundTexId = 0;
      }
      return;
    }
    const tex = this.getOrCreateTex(texId);
    if (this.glBoundTexId !== texId || !tex) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      this.glBoundTexId = tex ? texId : 0;
    }
  }

  private restoreSafeTextureBinding(): void {
    const safeTexId =
      this.boundTexId > 0 && !this.isTexAttachedToFbo(this.boundFboId, this.boundTexId)
        ? this.boundTexId
        : 0;
    if (safeTexId !== this.glBoundTexId) {
      this.bindGlTexture(safeTexId);
    }
  }

  private unbindFeedbackTextureForFbo(fboId: number): void {
    if (fboId > 0 && this.glBoundTexId > 0 && this.isTexAttachedToFbo(fboId, this.glBoundTexId)) {
      this.bindGlTexture(0);
    }
  }

  private getOrCreateTex(id: number): WebGLTexture | null {
    if (!this.gl || id === 0) return null;
    let tex = this.textures.get(id);
    if (!tex) {
      const created = this.gl.createTexture();
      if (!created) return null;
      tex = created;
      this.textures.set(id, tex);
      this.gl.activeTexture(this.gl.TEXTURE0);
      this.gl.bindTexture(this.gl.TEXTURE_2D, tex);
      this.glBoundTexId = id;
      this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MIN_FILTER, this.gl.NEAREST);
      this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MAG_FILTER, this.gl.NEAREST);
      this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_S, this.gl.REPEAT);
      this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_T, this.gl.REPEAT);
    }
    return tex;
  }

  private getOrCreateFbo(id: number): WebGLFramebuffer | null {
    if (!this.gl || id === 0) return null;
    let fbo = this.fbos.get(id);
    if (!fbo) {
      const created = this.gl.createFramebuffer();
      if (!created) return null;
      fbo = created;
      this.fbos.set(id, fbo);
    }
    return fbo;
  }

  private getOrCreateRbo(id: number): WebGLRenderbuffer | null {
    if (!this.gl || id === 0) return null;
    let rbo = this.rbos.get(id);
    if (!rbo) {
      const created = this.gl.createRenderbuffer();
      if (!created) return null;
      rbo = created;
      this.rbos.set(id, rbo);
    }
    return rbo;
  }

  private clearGpuObjectMirrors(): void {
    this.textures.clear();
    this.fbos.clear();
    this.rbos.clear();
    this.fboAttachments.clear();
    this.vbo = null;
    this.vao = null;
    this.program = null;
    this.uMVP = null;
    this.uPointSize = null;
    this.uTex = null;
    this.uUseTex = null;
    this.uAlphaTest = null;
    this.uAlphaFunc = null;
    this.uAlphaRef = null;
    this.tex2DEnabled = false;
    this.alphaTestEnabled = false;
    this.blendEnabled = false;
    this.scissorEnabled = false;
    this.stencilEnabled = false;
    this.depthEnabled = false;
    this.colorMaskState = [true, true, true, true];
    this.alphaFunc = 0x0207;
    this.alphaRef = 0.0;
    this.pointSize = 1.0;
    this.boundTexId = 0;
    this.glBoundTexId = 0;
    this.boundFboId = 0;
    this.lastBlitTexId = 0;
    this.mvp.set(IDENTITY_MVP);
  }

  private setupPipeline(gl: WebGL2RenderingContext): void {
    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SHADER);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SHADER);
    const prog = gl.createProgram();
    if (!prog) throw new Error('WebGL2 createProgram failed');
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(prog) ?? 'unknown link error';
      throw new Error(`WebGL2 program link failed: ${log}`);
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    this.program = prog;

    this.uMVP = gl.getUniformLocation(prog, 'uMVP');
    this.uPointSize = gl.getUniformLocation(prog, 'uPointSize');
    this.uTex = gl.getUniformLocation(prog, 'uTex');
    this.uUseTex = gl.getUniformLocation(prog, 'uUseTex');
    this.uAlphaTest = gl.getUniformLocation(prog, 'uAlphaTest');
    this.uAlphaFunc = gl.getUniformLocation(prog, 'uAlphaFunc');
    this.uAlphaRef = gl.getUniformLocation(prog, 'uAlphaRef');

    this.vao = gl.createVertexArray();
    this.vbo = gl.createBuffer();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    // Stride = 20 bytes: x(f32), y(f32), u(f32), v(f32), rgba(4x u8 normalized)
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 20, 8);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 20, 16);

    gl.useProgram(prog);
    gl.uniform1i(this.uTex, 0);
    gl.uniform1f(this.uPointSize, 1.0);
    gl.uniform1i(this.uUseTex, 0);
    gl.uniform1i(this.uAlphaTest, 0);
    gl.uniform1i(this.uAlphaFunc, this.alphaFunc);
    gl.uniform1f(this.uAlphaRef, 0.0);
    gl.uniformMatrix4fv(this.uMVP, false, this.mvp);

    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.glBoundTexId = 0;
  }

  init(): void {
    // Use preserveDrawingBuffer: false (standard WebGL2 swapchain) to avoid
    // persistent backbuffer copy bugs / stale-frame swapchain cycling on legacy
    // Windows 7 ANGLE D3D11 + Firefox ESR drivers. captureCanvasPng() handles
    // synchronous screenshots by re-blitting the active FBO texture on demand.
    const baseAttrs: WebGLContextAttributes = {
      alpha: false,
      antialias: false,
      depth: true,
      stencil: true,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
    };
    const gl =
      this.canvas.getContext('webgl2', {
        ...baseAttrs,
        powerPreference: 'high-performance',
      }) ?? this.canvas.getContext('webgl2', baseAttrs);
    if (!gl) {
      throw new Error('WebGL2 is not supported by this browser');
    }
    this.gl = gl;
    this.contextLost = typeof gl.isContextLost === 'function' ? gl.isContextLost() : false;
    this.viewportState = [0, 0, this.canvas.width || 640, this.canvas.height || 480];
    this.scissorState = [0, 0, this.canvas.width || 640, this.canvas.height || 480];

    if (!this.listenersAttached && typeof this.canvas.addEventListener === 'function') {
      this.canvas.addEventListener('webglcontextlost', this.boundHandleContextLost, false);
      this.canvas.addEventListener('webglcontextrestored', this.boundHandleContextRestored, false);
      this.listenersAttached = true;
    }

    this.setupPipeline(gl);
  }

  /**
   * Captures the current rendered frame as a PNG data URL even when
   * preserveDrawingBuffer is false, by re-blitting the last offscreen FBO
   * color texture (`lastBlitTexId`) onto the default framebuffer immediately
   * before calling `toDataURL()`.
   *
   * Note: because the WebGL2 context is created with `preserveDrawingBuffer: false`,
   * reliable capture outside the active `requestAnimationFrame` turn depends on
   * a tracked offscreen FBO texture (`lastBlitTexId > 0`). If the WebGL context is
   * currently lost, returns an empty string; if called before the first FBO blit
   * (`lastBlitTexId === 0`), falls back to `canvas.toDataURL()` (which may be blank
   * once the browser has composited the drawing buffer).
   */
  captureCanvasPng(): string {
    const gl = this.gl;
    if (!gl || this.isGlLost(gl)) {
      return '';
    }
    if (this.lastBlitTexId === 0 || !this.program || !this.vao || !this.vbo) {
      return this.canvas.toDataURL('image/png');
    }
    const blitTex = this.textures.get(this.lastBlitTexId);
    if (!blitTex) {
      return this.canvas.toDataURL('image/png');
    }

    const w = this.canvas.width || this.viewportState[2];
    const h = this.canvas.height || this.viewportState[3];

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.DEPTH_TEST);
    gl.colorMask(true, true, true, true);

    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, blitTex);
    gl.uniform1i(this.uUseTex, 1);
    gl.uniform1i(this.uAlphaTest, 0);
    gl.uniformMatrix4fv(this.uMVP, false, IDENTITY_MVP);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, FULLSCREEN_BLIT_VERTS, gl.STREAM_DRAW);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    const png = this.canvas.toDataURL('image/png');

    // Restore GL state cleanly without introducing a feedback loop
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.glBoundTexId = 0;

    gl.bindFramebuffer(
      gl.FRAMEBUFFER,
      this.boundFboId > 0 ? this.getOrCreateFbo(this.boundFboId) : null
    );
    this.restoreSafeTextureBinding();

    gl.viewport(
      this.viewportState[0],
      this.viewportState[1],
      this.viewportState[2],
      this.viewportState[3]
    );
    gl.scissor(
      this.scissorState[0],
      this.scissorState[1],
      this.scissorState[2],
      this.scissorState[3]
    );
    if (this.scissorEnabled) gl.enable(gl.SCISSOR_TEST);
    else gl.disable(gl.SCISSOR_TEST);
    if (this.blendEnabled) gl.enable(gl.BLEND);
    else gl.disable(gl.BLEND);
    if (this.stencilEnabled) gl.enable(gl.STENCIL_TEST);
    else gl.disable(gl.STENCIL_TEST);
    if (this.depthEnabled) gl.enable(gl.DEPTH_TEST);
    else gl.disable(gl.DEPTH_TEST);
    gl.colorMask(
      this.colorMaskState[0],
      this.colorMaskState[1],
      this.colorMaskState[2],
      this.colorMaskState[3]
    );
    gl.uniform1i(this.uAlphaTest, this.alphaTestEnabled ? 1 : 0);
    gl.uniformMatrix4fv(this.uMVP, false, this.mvp);

    return png;
  }

  quit(): void {
    if (this.listenersAttached && typeof this.canvas.removeEventListener === 'function') {
      this.canvas.removeEventListener('webglcontextlost', this.boundHandleContextLost, false);
      this.canvas.removeEventListener('webglcontextrestored', this.boundHandleContextRestored, false);
      this.listenersAttached = false;
    }

    const gl = this.gl;
    if (gl && !this.isGlLost(gl)) {
      for (const tex of this.textures.values()) gl.deleteTexture(tex);
      for (const fbo of this.fbos.values()) gl.deleteFramebuffer(fbo);
      for (const rbo of this.rbos.values()) gl.deleteRenderbuffer(rbo);
      if (this.vbo) gl.deleteBuffer(this.vbo);
      if (this.vao) gl.deleteVertexArray(this.vao);
      if (this.program) gl.deleteProgram(this.program);

      // Reset reused WebGL2 context pipeline state cleanly before next session
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      gl.useProgram(null);
      gl.disable(gl.BLEND);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.disable(gl.DEPTH_TEST);
      gl.colorMask(true, true, true, true);
      gl.stencilMask(0xff);
    }
    this.clearGpuObjectMirrors();
    this.gl = null;
    this.contextLost = false;
  }

  private execCmdBuf(bufPtr: number, wordCount: number): void {
    const gl = this.gl;
    if (!gl || this.isGlLost(gl) || !this.memory || wordCount <= 0) return;

    const memBuf = this.memory.buffer;
    const u32 = new Uint32Array(memBuf, bufPtr, wordCount);
    const i32 = new Int32Array(memBuf, bufPtr, wordCount);
    const f32 = new Float32Array(memBuf, bufPtr, wordCount);
    const u8 = new Uint8Array(memBuf);

    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);

    let p = 0;
    let lastUseTex = -1;
    let vboBound = false;
    while (p < wordCount) {
      const op = u32[p++];
      switch (op) {
        case CMD_VIEWPORT: {
          const x = i32[p];
          const y = i32[p + 1];
          const w = i32[p + 2];
          const h = i32[p + 3];
          this.viewportState = [x, y, w, h];
          gl.viewport(x, y, w, h);
          p += 4;
          break;
        }
        case CMD_SCISSOR: {
          const x = i32[p];
          const y = i32[p + 1];
          const w = i32[p + 2];
          const h = i32[p + 3];
          this.scissorState = [x, y, w, h];
          gl.scissor(x, y, w, h);
          p += 4;
          break;
        }
        case CMD_CLEAR_COLOR: {
          gl.clearColor(f32[p], f32[p + 1], f32[p + 2], f32[p + 3]);
          p += 4;
          break;
        }
        case CMD_CLEAR: {
          // Strict WebGL2 / ANGLE D3D11 guard: never clear an FBO while its
          // attached color texture is still bound on TEXTURE0.
          this.unbindFeedbackTextureForFbo(this.boundFboId);
          gl.clear(u32[p++]);
          break;
        }
        case CMD_ENABLE: {
          const cap = u32[p++];
          const en = u32[p++] !== 0;
          if (cap === GL_TEXTURE_2D) {
            this.tex2DEnabled = en;
            // After e_BlitFramebuffer finishes and calls glDisable(GL_TEXTURE_2D),
            // eagerly unbind any FBO color texture from TEXTURE0 so it cannot linger
            // into the next frame's render-target bind.
            if (!en && this.glBoundTexId > 0 && this.isTexAttachedToAnyFbo(this.glBoundTexId)) {
              this.bindGlTexture(0);
            }
          } else if (cap === GL_ALPHA_TEST) {
            this.alphaTestEnabled = en;
            gl.uniform1i(this.uAlphaTest, en ? 1 : 0);
          } else if (
            cap === GL_BLEND ||
            cap === GL_SCISSOR_TEST ||
            cap === GL_STENCIL_TEST ||
            cap === GL_DEPTH_TEST
          ) {
            if (cap === GL_BLEND) this.blendEnabled = en;
            else if (cap === GL_SCISSOR_TEST) this.scissorEnabled = en;
            else if (cap === GL_STENCIL_TEST) this.stencilEnabled = en;
            else if (cap === GL_DEPTH_TEST) this.depthEnabled = en;
            if (en) gl.enable(cap);
            else gl.disable(cap);
          }
          break;
        }
        case CMD_BLEND_FUNC: {
          gl.blendFunc(u32[p], u32[p + 1]);
          p += 2;
          break;
        }
        case CMD_ALPHA_FUNC: {
          this.alphaFunc = u32[p++];
          this.alphaRef = f32[p++];
          gl.uniform1i(this.uAlphaFunc, this.alphaFunc);
          gl.uniform1f(this.uAlphaRef, this.alphaRef);
          break;
        }
        case CMD_BIND_TEXTURE: {
          const texId = u32[p++];
          this.boundTexId = texId;
          this.restoreSafeTextureBinding();
          break;
        }
        case CMD_BIND_FBO: {
          const fboId = u32[p++];
          // Unbind any texture attached to the target FBO BEFORE binding the FBO
          // to prevent RTV/SRV feedback hazards on Firefox WebGL2 / ANGLE D3D11.
          this.unbindFeedbackTextureForFbo(fboId);
          this.boundFboId = fboId;
          gl.bindFramebuffer(gl.FRAMEBUFFER, fboId > 0 ? this.getOrCreateFbo(fboId) : null);
          if (fboId === 0) {
            this.restoreSafeTextureBinding();
          }
          break;
        }
        case CMD_STENCIL_MASK: {
          gl.stencilMask(u32[p++]);
          break;
        }
        case CMD_STENCIL_FUNC: {
          gl.stencilFunc(u32[p], i32[p + 1], u32[p + 2]);
          p += 3;
          break;
        }
        case CMD_STENCIL_OP: {
          gl.stencilOp(u32[p], u32[p + 1], u32[p + 2]);
          p += 3;
          break;
        }
        case CMD_COLOR_MASK: {
          const r = u32[p] !== 0;
          const g = u32[p + 1] !== 0;
          const b = u32[p + 2] !== 0;
          const a = u32[p + 3] !== 0;
          this.colorMaskState = [r, g, b, a];
          gl.colorMask(r, g, b, a);
          p += 4;
          break;
        }
        case CMD_POINT_SIZE: {
          this.pointSize = f32[p++];
          gl.uniform1f(this.uPointSize, this.pointSize);
          break;
        }
        case CMD_LINE_WIDTH: {
          gl.lineWidth(f32[p++]);
          break;
        }
        case CMD_SET_MVP: {
          for (let i = 0; i < 16; i++) {
            const v = f32[p + i];
            this.scratchF32[i] = v;
            this.mvp[i] = v;
          }
          p += 16;
          gl.uniformMatrix4fv(this.uMVP, false, this.scratchF32);
          break;
        }
        case CMD_DRAW_TRIS:
        case CMD_DRAW_LINES:
        case CMD_DRAW_POINTS: {
          const vCount = u32[p++];
          const byteStart = bufPtr + p * 4;
          const byteLen = vCount * 20;
          p += vCount * 5;
          if (vCount > 0) {
            const hasFeedback = this.isTexAttachedToFbo(this.boundFboId, this.boundTexId);
            const wantTex = this.tex2DEnabled && this.boundTexId > 0 && !hasFeedback ? 1 : 0;
            if (wantTex === 1) {
              if (this.glBoundTexId !== this.boundTexId) {
                this.bindGlTexture(this.boundTexId);
              }
            } else {
              // Even when uUseTex == 0, Firefox's WebGL2 validator checks all active
              // sampler units against the bound FBO's attachments and drops the draw
              // with GL_INVALID_OPERATION if a feedback loop exists.
              this.unbindFeedbackTextureForFbo(this.boundFboId);
            }
            if (wantTex !== lastUseTex) {
              gl.uniform1i(this.uUseTex, wantTex);
              lastUseTex = wantTex;
            }
            if (!vboBound) {
              gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
              vboBound = true;
            }
            if (this.boundFboId === 0 && wantTex === 1 && this.isTexAttachedToAnyFbo(this.boundTexId)) {
              this.lastBlitTexId = this.boundTexId;
            }
            gl.bufferData(gl.ARRAY_BUFFER, u8.subarray(byteStart, byteStart + byteLen), gl.STREAM_DRAW);
            const mode =
              op === CMD_DRAW_TRIS
                ? gl.TRIANGLES
                : op === CMD_DRAW_LINES
                  ? gl.LINES
                  : gl.POINTS;
            gl.drawArrays(mode, 0, vCount);
          }
          break;
        }
        case CMD_TEX_PARAM: {
          const texId = u32[p++];
          const pname = u32[p++];
          let param = i32[p++];
          if (param === GL_CLAMP) param = gl.CLAMP_TO_EDGE;
          const tex = this.getOrCreateTex(texId);
          if (tex) {
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, tex);
            this.glBoundTexId = texId;
            gl.texParameteri(gl.TEXTURE_2D, pname, param);
            this.restoreSafeTextureBinding();
          }
          break;
        }
        default: {
          // Unknown opcode — abort remaining buffer safely
          return;
        }
      }
    }
  }

  createImports(): Record<string, WebAssembly.ImportValue> {
    return {
      gl_init: () => this.init(),
      gl_quit: () => this.quit(),
      gl_exec: (bufPtr: number, wordCount: number) => this.execCmdBuf(bufPtr, wordCount),

      gl_tex_image_2d: (
        texId: number,
        level: number,
        _internalFmt: number,
        w: number,
        h: number,
        fmt: number,
        pixelsPtr: number
      ) => {
        const gl = this.gl;
        if (!gl || this.isGlLost(gl) || !this.memory || texId === 0 || w <= 0 || h <= 0) return;
        const tex = this.getOrCreateTex(texId);
        if (!tex) return;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        this.glBoundTexId = texId;
        if (pixelsPtr === 0) {
          gl.texImage2D(gl.TEXTURE_2D, level, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        } else {
          const mem = new Uint8Array(this.memory.buffer);
          const count = w * h;
          const rgba =
            fmt === GL_RGB
              ? expandRgbToRgba(mem.subarray(pixelsPtr, pixelsPtr + count * 3), count)
              : mem.subarray(pixelsPtr, pixelsPtr + count * 4);
          gl.texImage2D(gl.TEXTURE_2D, level, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
        }
        this.restoreSafeTextureBinding();
      },

      gl_tex_sub_image_2d: (
        texId: number,
        level: number,
        x: number,
        y: number,
        w: number,
        h: number,
        fmt: number,
        pixelsPtr: number
      ) => {
        const gl = this.gl;
        if (!gl || this.isGlLost(gl) || !this.memory || texId === 0 || pixelsPtr === 0 || w <= 0 || h <= 0) return;
        const tex = this.getOrCreateTex(texId);
        if (!tex) return;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        this.glBoundTexId = texId;
        const mem = new Uint8Array(this.memory.buffer);
        const count = w * h;
        const rgba =
          fmt === GL_RGB
            ? expandRgbToRgba(mem.subarray(pixelsPtr, pixelsPtr + count * 3), count)
            : mem.subarray(pixelsPtr, pixelsPtr + count * 4);
        gl.texSubImage2D(gl.TEXTURE_2D, level, x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
        this.restoreSafeTextureBinding();
      },

      gl_delete_texture: (texId: number) => {
        const gl = this.gl;
        const tex = this.textures.get(texId);
        if (gl && !this.isGlLost(gl) && tex) {
          gl.deleteTexture(tex);
        }
        this.textures.delete(texId);
        for (const atts of this.fboAttachments.values()) {
          for (const [att, attachedTex] of atts.entries()) {
            if (attachedTex === texId) atts.delete(att);
          }
        }
        if (this.boundTexId === texId) this.boundTexId = 0;
        if (this.glBoundTexId === texId) this.glBoundTexId = 0;
        if (this.lastBlitTexId === texId) this.lastBlitTexId = 0;
      },

      gl_fbo_tex2d: (fboId: number, attachment: number, texId: number, level: number) => {
        const gl = this.gl;
        if (!gl || this.isGlLost(gl) || fboId === 0) return;
        const fbo = this.getOrCreateFbo(fboId);
        const tex = texId > 0 ? this.getOrCreateTex(texId) : null;

        let atts = this.fboAttachments.get(fboId);
        if (!atts) {
          atts = new Map<number, number>();
          this.fboAttachments.set(fboId, atts);
        }
        if (texId > 0) {
          atts.set(attachment, texId);
          // FBO color attachments are NPOT screen-space textures; clamp wrap to edge
          // for maximum driver compatibility, then immediately unbind from TEXTURE0
          // before attaching so the texture is never simultaneously SRV + RTV.
          if (tex) {
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, tex);
            this.glBoundTexId = texId;
            if (gl.CLAMP_TO_EDGE !== undefined) {
              gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
              gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            }
          }
          if (this.glBoundTexId === texId) {
            this.bindGlTexture(0);
          }
        } else {
          atts.delete(attachment);
        }

        this.unbindFeedbackTextureForFbo(fboId);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, attachment, gl.TEXTURE_2D, tex, level);
        if (fboId !== this.boundFboId) {
          gl.bindFramebuffer(
            gl.FRAMEBUFFER,
            this.boundFboId > 0 ? this.getOrCreateFbo(this.boundFboId) : null
          );
        }
        this.restoreSafeTextureBinding();
      },

      gl_fbo_rbo: (fboId: number, attachment: number, rboId: number) => {
        const gl = this.gl;
        if (!gl || this.isGlLost(gl) || fboId === 0) return;
        const fbo = this.getOrCreateFbo(fboId);
        const rbo = rboId > 0 ? this.getOrCreateRbo(rboId) : null;
        this.unbindFeedbackTextureForFbo(fboId);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, attachment, gl.RENDERBUFFER, rbo);
        if (fboId !== this.boundFboId) {
          gl.bindFramebuffer(
            gl.FRAMEBUFFER,
            this.boundFboId > 0 ? this.getOrCreateFbo(this.boundFboId) : null
          );
        }
      },

      gl_rbo_storage: (rboId: number, internalFmt: number, w: number, h: number) => {
        const gl = this.gl;
        if (!gl || this.isGlLost(gl) || rboId === 0) return;
        const rbo = this.getOrCreateRbo(rboId);
        gl.bindRenderbuffer(gl.RENDERBUFFER, rbo);
        const fmt = internalFmt === GL_DEPTH_STENCIL_OES ? gl.DEPTH24_STENCIL8 : internalFmt;
        gl.renderbufferStorage(gl.RENDERBUFFER, fmt, w, h);
      },

      gl_check_fbo: (fboId: number): number => {
        const gl = this.gl;
        if (!gl || this.isGlLost(gl)) return 0;
        const fbo = fboId > 0 ? this.getOrCreateFbo(fboId) : null;
        this.unbindFeedbackTextureForFbo(fboId);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        if (fboId !== this.boundFboId) {
          gl.bindFramebuffer(
            gl.FRAMEBUFFER,
            this.boundFboId > 0 ? this.getOrCreateFbo(this.boundFboId) : null
          );
        }
        return status;
      },

      gl_delete_fbo: (fboId: number) => {
        const gl = this.gl;
        const fbo = this.fbos.get(fboId);
        if (gl && !this.isGlLost(gl) && fbo) gl.deleteFramebuffer(fbo);
        this.fbos.delete(fboId);
        this.fboAttachments.delete(fboId);
        if (this.boundFboId === fboId) {
          this.boundFboId = 0;
          if (gl && !this.isGlLost(gl)) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          }
        }
      },

      gl_delete_rbo: (rboId: number) => {
        const gl = this.gl;
        const rbo = this.rbos.get(rboId);
        if (gl && !this.isGlLost(gl) && rbo) gl.deleteRenderbuffer(rbo);
        this.rbos.delete(rboId);
      },

      gl_read_pixels: (x: number, y: number, w: number, h: number, fmt: number, pixelsPtr: number) => {
        const gl = this.gl;
        if (!gl || this.isGlLost(gl) || !this.memory || pixelsPtr === 0 || w <= 0 || h <= 0) return;
        const count = w * h;
        const mem = new Uint8Array(this.memory.buffer);
        if (fmt === GL_RGB) {
          const tmp = new Uint8Array(count * 4);
          gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, tmp);
          for (let i = 0, s = 0, d = pixelsPtr; i < count; i++, s += 4, d += 3) {
            mem[d] = tmp[s];
            mem[d + 1] = tmp[s + 1];
            mem[d + 2] = tmp[s + 2];
          }
        } else {
          gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, mem.subarray(pixelsPtr, pixelsPtr + count * 4));
        }
      },
    };
  }
}
