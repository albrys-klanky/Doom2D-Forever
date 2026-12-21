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

export class WebGL2Host {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private memory: WebAssembly.Memory | null = null;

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

  private tex2DEnabled = false;
  private alphaFunc = 0x0207; // GL_ALWAYS
  private alphaRef = 0.0;
  private pointSize = 1.0;
  private boundTexId = 0;
  private boundFboId = 0;
  private mvp = new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ]);
  private scratchF32 = new Float32Array(16);

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
  }

  setMemory(memory: WebAssembly.Memory): void {
    this.memory = memory;
  }

  private getOrCreateTex(id: number): WebGLTexture | null {
    if (!this.gl || id === 0) return null;
    let tex = this.textures.get(id);
    if (!tex) {
      const created = this.gl.createTexture();
      if (!created) return null;
      tex = created;
      this.textures.set(id, tex);
      this.gl.bindTexture(this.gl.TEXTURE_2D, tex);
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

  init(): void {
    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: true,
      stencil: true,
      premultipliedAlpha: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    if (!gl) {
      throw new Error('WebGL2 is not supported by this browser');
    }
    this.gl = gl;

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
  }

  quit(): void {
    const gl = this.gl;
    if (gl) {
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
    this.textures.clear();
    this.fbos.clear();
    this.rbos.clear();
    this.vbo = null;
    this.vao = null;
    this.program = null;
    this.gl = null;
    this.tex2DEnabled = false;
    this.alphaFunc = 0x0207;
    this.alphaRef = 0.0;
    this.pointSize = 1.0;
    this.boundTexId = 0;
    this.boundFboId = 0;
  }

  private execCmdBuf(bufPtr: number, wordCount: number): void {
    const gl = this.gl;
    if (!gl || !this.memory || wordCount <= 0) return;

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
          gl.viewport(i32[p], i32[p + 1], i32[p + 2], i32[p + 3]);
          p += 4;
          break;
        }
        case CMD_SCISSOR: {
          gl.scissor(i32[p], i32[p + 1], i32[p + 2], i32[p + 3]);
          p += 4;
          break;
        }
        case CMD_CLEAR_COLOR: {
          gl.clearColor(f32[p], f32[p + 1], f32[p + 2], f32[p + 3]);
          p += 4;
          break;
        }
        case CMD_CLEAR: {
          gl.clear(u32[p++]);
          break;
        }
        case CMD_ENABLE: {
          const cap = u32[p++];
          const en = u32[p++] !== 0;
          if (cap === GL_TEXTURE_2D) {
            this.tex2DEnabled = en;
          } else if (cap === GL_ALPHA_TEST) {
            gl.uniform1i(this.uAlphaTest, en ? 1 : 0);
          } else if (
            cap === GL_BLEND ||
            cap === GL_SCISSOR_TEST ||
            cap === GL_STENCIL_TEST ||
            cap === GL_DEPTH_TEST
          ) {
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
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, texId > 0 ? this.getOrCreateTex(texId) : null);
          break;
        }
        case CMD_BIND_FBO: {
          const fboId = u32[p++];
          this.boundFboId = fboId;
          gl.bindFramebuffer(gl.FRAMEBUFFER, fboId > 0 ? this.getOrCreateFbo(fboId) : null);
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
          gl.colorMask(u32[p] !== 0, u32[p + 1] !== 0, u32[p + 2] !== 0, u32[p + 3] !== 0);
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
          for (let i = 0; i < 16; i++) this.scratchF32[i] = f32[p + i];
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
            const wantTex = this.tex2DEnabled && this.boundTexId > 0 ? 1 : 0;
            if (wantTex !== lastUseTex) {
              gl.uniform1i(this.uUseTex, wantTex);
              lastUseTex = wantTex;
            }
            if (!vboBound) {
              gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
              vboBound = true;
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
            gl.texParameteri(gl.TEXTURE_2D, pname, param);
            if (texId !== this.boundTexId) {
              gl.bindTexture(
                gl.TEXTURE_2D,
                this.boundTexId > 0 ? this.getOrCreateTex(this.boundTexId) : null
              );
            }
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
        if (!gl || !this.memory || texId === 0 || w <= 0 || h <= 0) return;
        const tex = this.getOrCreateTex(texId);
        if (!tex) return;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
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
        if (texId !== this.boundTexId) {
          gl.bindTexture(
            gl.TEXTURE_2D,
            this.boundTexId > 0 ? this.getOrCreateTex(this.boundTexId) : null
          );
        }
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
        if (!gl || !this.memory || texId === 0 || pixelsPtr === 0 || w <= 0 || h <= 0) return;
        const tex = this.getOrCreateTex(texId);
        if (!tex) return;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        const mem = new Uint8Array(this.memory.buffer);
        const count = w * h;
        const rgba =
          fmt === GL_RGB
            ? expandRgbToRgba(mem.subarray(pixelsPtr, pixelsPtr + count * 3), count)
            : mem.subarray(pixelsPtr, pixelsPtr + count * 4);
        gl.texSubImage2D(gl.TEXTURE_2D, level, x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
        if (texId !== this.boundTexId) {
          gl.bindTexture(
            gl.TEXTURE_2D,
            this.boundTexId > 0 ? this.getOrCreateTex(this.boundTexId) : null
          );
        }
      },

      gl_delete_texture: (texId: number) => {
        const gl = this.gl;
        const tex = this.textures.get(texId);
        if (gl && tex) {
          gl.deleteTexture(tex);
        }
        this.textures.delete(texId);
        if (this.boundTexId === texId) this.boundTexId = 0;
      },

      gl_fbo_tex2d: (fboId: number, attachment: number, texId: number, level: number) => {
        const gl = this.gl;
        if (!gl || fboId === 0) return;
        const fbo = this.getOrCreateFbo(fboId);
        const tex = texId > 0 ? this.getOrCreateTex(texId) : null;
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, attachment, gl.TEXTURE_2D, tex, level);
        if (fboId !== this.boundFboId) {
          gl.bindFramebuffer(
            gl.FRAMEBUFFER,
            this.boundFboId > 0 ? this.getOrCreateFbo(this.boundFboId) : null
          );
        }
      },

      gl_fbo_rbo: (fboId: number, attachment: number, rboId: number) => {
        const gl = this.gl;
        if (!gl || fboId === 0) return;
        const fbo = this.getOrCreateFbo(fboId);
        const rbo = rboId > 0 ? this.getOrCreateRbo(rboId) : null;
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
        if (!gl || rboId === 0) return;
        const rbo = this.getOrCreateRbo(rboId);
        gl.bindRenderbuffer(gl.RENDERBUFFER, rbo);
        const fmt = internalFmt === GL_DEPTH_STENCIL_OES ? gl.DEPTH24_STENCIL8 : internalFmt;
        gl.renderbufferStorage(gl.RENDERBUFFER, fmt, w, h);
      },

      gl_check_fbo: (fboId: number): number => {
        const gl = this.gl;
        if (!gl) return 0;
        const fbo = fboId > 0 ? this.getOrCreateFbo(fboId) : null;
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
        if (gl && fbo) gl.deleteFramebuffer(fbo);
        this.fbos.delete(fboId);
        if (this.boundFboId === fboId) this.boundFboId = 0;
      },

      gl_delete_rbo: (rboId: number) => {
        const gl = this.gl;
        const rbo = this.rbos.get(rboId);
        if (gl && rbo) gl.deleteRenderbuffer(rbo);
        this.rbos.delete(rboId);
      },

      gl_read_pixels: (x: number, y: number, w: number, h: number, fmt: number, pixelsPtr: number) => {
        const gl = this.gl;
        if (!gl || !this.memory || pixelsPtr === 0 || w <= 0 || h <= 0) return;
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
