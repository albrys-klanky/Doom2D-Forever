import { describe, expect, it, vi } from 'vitest';
import { WebGL2Host } from './webgl2';

const CMD_VIEWPORT = 1;
const CMD_SCISSOR = 2;
const CMD_CLEAR_COLOR = 3;
const CMD_CLEAR = 4;
const CMD_ENABLE = 5;
const CMD_BIND_TEXTURE = 8;
const CMD_BIND_FBO = 9;
const CMD_SET_MVP = 16;
const CMD_DRAW_TRIS = 17;
const CMD_TEX_PARAM = 20;

const GL_SCISSOR_TEST = 0x0c11;
const GL_BLEND = 0x0be2;
const GL_TEXTURE_2D = 0x0de1;
const GL_ALPHA_TEST = 0x0bc0;
const GL_COLOR_ATTACHMENT0 = 0x8ce0;
const GL_COLOR_BUFFER_BIT = 0x4000;
const GL_NEAREST = 0x2600;
const GL_TEXTURE_MIN_FILTER = 0x2801;
const GL_TEXTURE_MAG_FILTER = 0x2800;

interface FeedbackViolation {
  op: string;
  fbo: unknown;
  tex: unknown;
  uUseTex: number;
}

function createMockWebGL2(opts: { failHighPerf?: boolean } = {}) {
  let nextId = 1;
  let boundFbo: unknown = null;
  let boundTex: unknown = null;
  let uUseTexValue = 0;
  let contextLost = false;
  const fboBindHistory: unknown[] = [];
  const fboColorAttachment = new Map<unknown, unknown>();
  const feedbackViolations: FeedbackViolation[] = [];
  const listeners = new Map<string, Set<(...args: any[]) => void>>();

  const checkFeedback = (op: string): boolean => {
    if (boundFbo && boundTex && fboColorAttachment.get(boundFbo) === boundTex) {
      feedbackViolations.push({ op, fbo: boundFbo, tex: boundTex, uUseTex: uUseTexValue });
      return true;
    }
    return false;
  };

  const gl: Record<string, any> = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    NEAREST: 0x2600,
    REPEAT: 0x2901,
    CLAMP_TO_EDGE: 0x812f,
    RGBA8: 0x8058,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    FRAMEBUFFER: 0x8d40,
    RENDERBUFFER: 0x8d41,
    DEPTH24_STENCIL8: 0x88f0,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    ARRAY_BUFFER: 0x8892,
    STREAM_DRAW: 0x88e0,
    FLOAT: 0x1406,
    SCISSOR_TEST: 0x0c11,
    BLEND: 0x0be2,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    DEPTH_TEST: 0x0b71,
    STENCIL_TEST: 0x0b90,
    CULL_FACE: 0x0b44,
    COLOR_BUFFER_BIT: 0x4000,
    TRIANGLES: 4,
    LINES: 1,
    POINTS: 0,

    isContextLost: vi.fn(() => contextLost),
    createShader: vi.fn(() => ({ kind: 'shader', id: nextId++ })),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => true),
    getShaderInfoLog: vi.fn(() => ''),
    deleteShader: vi.fn(),
    createProgram: vi.fn(() => ({ kind: 'program', id: nextId++ })),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => true),
    getProgramInfoLog: vi.fn(() => ''),
    deleteProgram: vi.fn(),
    useProgram: vi.fn(),
    getUniformLocation: vi.fn((_p, name) => ({ uniform: name })),
    uniform1i: vi.fn((loc, val) => {
      if (loc && loc.uniform === 'uUseTex') uUseTexValue = val;
    }),
    uniform1f: vi.fn(),
    uniformMatrix4fv: vi.fn(),
    createVertexArray: vi.fn(() => ({ kind: 'vao', id: nextId++ })),
    bindVertexArray: vi.fn(),
    deleteVertexArray: vi.fn(),
    createBuffer: vi.fn(() => ({ kind: 'vbo', id: nextId++ })),
    bindBuffer: vi.fn(),
    bufferData: vi.fn(),
    deleteBuffer: vi.fn(),
    enableVertexAttribArray: vi.fn(),
    vertexAttribPointer: vi.fn(),
    pixelStorei: vi.fn(),
    UNPACK_ALIGNMENT: 0x0cf5,
    PACK_ALIGNMENT: 0x0d05,
    activeTexture: vi.fn(),
    createTexture: vi.fn(() => ({ kind: 'tex', id: nextId++ })),
    bindTexture: vi.fn((_t, obj) => {
      boundTex = obj;
    }),
    texParameteri: vi.fn(),
    texImage2D: vi.fn(),
    texSubImage2D: vi.fn(),
    deleteTexture: vi.fn((tex) => {
      for (const [fbo, attTex] of fboColorAttachment.entries()) {
        if (attTex === tex) fboColorAttachment.delete(fbo);
      }
      if (boundTex === tex) boundTex = null;
    }),
    createFramebuffer: vi.fn(() => ({ kind: 'fbo', id: nextId++ })),
    bindFramebuffer: vi.fn((_t, obj) => {
      boundFbo = obj;
      fboBindHistory.push(obj);
      checkFeedback('bindFramebuffer');
    }),
    framebufferTexture2D: vi.fn((_t, att, _texTarget, tex) => {
      if (boundFbo && att === GL_COLOR_ATTACHMENT0) {
        if (tex) fboColorAttachment.set(boundFbo, tex);
        else fboColorAttachment.delete(boundFbo);
      }
      checkFeedback('framebufferTexture2D');
    }),
    framebufferRenderbuffer: vi.fn(),
    checkFramebufferStatus: vi.fn(() => 0x8cd5),
    deleteFramebuffer: vi.fn((fbo) => {
      fboColorAttachment.delete(fbo);
      if (boundFbo === fbo) boundFbo = null;
    }),
    createRenderbuffer: vi.fn(() => ({ kind: 'rbo', id: nextId++ })),
    bindRenderbuffer: vi.fn(),
    renderbufferStorage: vi.fn(),
    deleteRenderbuffer: vi.fn(),
    enable: vi.fn(),
    disable: vi.fn(),
    blendFunc: vi.fn(),
    viewport: vi.fn(),
    scissor: vi.fn(),
    clearColor: vi.fn(),
    clear: vi.fn(() => {
      // Strict Firefox/ANGLE WebGL2 rule: reject clear if FBO texture is bound on TEXTURE0
      checkFeedback('clear');
    }),
    drawArrays: vi.fn(() => {
      // Strict Firefox/ANGLE WebGL2 rule: reject drawArrays even when uUseTex === 0
      checkFeedback('drawArrays');
    }),
    colorMask: vi.fn(),
    stencilFunc: vi.fn(),
    stencilOp: vi.fn(),
    stencilMask: vi.fn(),
    readPixels: vi.fn(),

    _getBoundFbo: () => boundFbo,
    _getBoundTex: () => boundTex,
    _fboBindHistory: fboBindHistory,
    _feedbackViolations: feedbackViolations,
    _setContextLost: (lost: boolean) => {
      contextLost = lost;
    },
  };

  const getContext = vi.fn((_type: string, attrs?: WebGLContextAttributes) => {
    if (opts.failHighPerf && attrs?.powerPreference === 'high-performance') {
      return null;
    }
    return gl;
  });

  const canvas = {
    width: 800,
    height: 600,
    getContext,
    toDataURL: vi.fn(() => 'data:image/png;base64,MOCK_PNG'),
    addEventListener: vi.fn((type: string, fn: (...args: any[]) => void) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    }),
    removeEventListener: vi.fn((type: string, fn: (...args: any[]) => void) => {
      listeners.get(type)?.delete(fn);
    }),
    _dispatch: (type: string, event: Record<string, any> = {}) => {
      for (const fn of listeners.get(type) ?? []) {
        fn(event);
      }
    },
  } as unknown as HTMLCanvasElement & { _dispatch: (type: string, ev?: Record<string, any>) => void };

  return { canvas, gl, getContext };
}

function writeCmdBuf(mem: WebAssembly.Memory, ptr: number, words: number[]): number {
  const u32 = new Uint32Array(mem.buffer, ptr, words.length);
  for (let i = 0; i < words.length; i++) u32[i] = words[i] >>> 0;
  return words.length;
}

function appendQuadDraw(words: number[]): void {
  // CMD_DRAW_TRIS with 3 vertices (each 5 words = 20 bytes)
  words.push(CMD_DRAW_TRIS, 3);
  for (let v = 0; v < 3; v++) {
    words.push(0, 0, 0, 0, 0xffffffff);
  }
}

describe('WebGL2Host Driver Equivalence & State Management', () => {
  it('restores previously bound FBO across gl_fbo_tex2d, gl_fbo_rbo, and gl_check_fbo', () => {
    const { canvas, gl } = createMockWebGL2();
    const host = new WebGL2Host(canvas);
    const mem = new WebAssembly.Memory({ initial: 1 });
    host.setMemory(mem);
    const imp = host.createImports() as Record<string, (...args: any[]) => any>;

    imp.gl_init();
    // Default FBO (null) is currently bound (boundFboId = 0)
    expect(gl._getBoundFbo()).toBeNull();

    // Attaching texture & renderbuffer to offscreen FBO #7 must restore default FBO (null)
    imp.gl_fbo_tex2d(7, GL_COLOR_ATTACHMENT0, 11, 0);
    expect(gl._getBoundFbo()).toBeNull();

    imp.gl_rbo_storage(3, 0x88f0, 640, 480);
    imp.gl_fbo_rbo(7, 0x821a, 3);
    expect(gl._getBoundFbo()).toBeNull();

    const status = imp.gl_check_fbo(7);
    expect(status).toBe(gl.FRAMEBUFFER_COMPLETE);
    expect(gl._getBoundFbo()).toBeNull();
    expect(gl._feedbackViolations).toEqual([]);
  });

  it('prevents FBO-texture feedback loops across e_ResizeFramebuffer, e_BlitFramebuffer, and post-loading frames', () => {
    const { canvas, gl } = createMockWebGL2();
    const host = new WebGL2Host(canvas);
    const mem = new WebAssembly.Memory({ initial: 2 });
    host.setMemory(mem);
    const imp = host.createImports() as Record<string, (...args: any[]) => any>;

    imp.gl_init();

    const FBO_ID = 1;
    const FRAME_TEX_ID = 1;
    const MENU_BG_TEX_ID = 2;
    const EXTRA_TEX_ID = 3;

    // 1. Reproduce e_ResizeFramebuffer: bind e_Frame -> texImage2D(null) -> texParams -> bind e_FBO -> attach e_Frame
    let count = writeCmdBuf(mem, 0, [CMD_BIND_TEXTURE, FRAME_TEX_ID]);
    imp.gl_exec(0, count);
    imp.gl_tex_image_2d(FRAME_TEX_ID, 0, 0x1907, 960, 410, 0x1907, 0);

    count = writeCmdBuf(mem, 0, [
      CMD_TEX_PARAM, FRAME_TEX_ID, GL_TEXTURE_MIN_FILTER, GL_NEAREST,
      CMD_TEX_PARAM, FRAME_TEX_ID, GL_TEXTURE_MAG_FILTER, GL_NEAREST,
      CMD_BIND_FBO, FBO_ID,
    ]);
    imp.gl_exec(0, count);
    imp.gl_fbo_tex2d(FBO_ID, GL_COLOR_ATTACHMENT0, FRAME_TEX_ID, 0);
    expect(imp.gl_check_fbo(FBO_ID)).toBe(gl.FRAMEBUFFER_COMPLETE);

    // Must have unbound e_Frame from TEXTURE0 before attaching & clamped FBO color texture wrap
    expect(gl._getBoundTex()).toBeNull();
    expect(gl.texParameteri).toHaveBeenCalledWith(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    expect(gl.texParameteri).toHaveBeenCalledWith(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    // 2. Frame 1 (last loading frame): draw into e_FBO, then blit e_Frame to FBO 0 (leaving e_Frame bound in Pascal!)
    const frame1: number[] = [
      CMD_BIND_FBO, FBO_ID,
      CMD_CLEAR, GL_COLOR_BUFFER_BIT,
      CMD_BIND_TEXTURE, MENU_BG_TEX_ID,
      CMD_ENABLE, GL_TEXTURE_2D, 1,
    ];
    appendQuadDraw(frame1);
    frame1.push(
      CMD_ENABLE, GL_TEXTURE_2D, 0,
      // e_SetRenderTarget(False) + e_BlitFramebuffer (does NOT call glBindTexture(0)!)
      CMD_BIND_FBO, 0,
      CMD_BIND_TEXTURE, FRAME_TEX_ID,
      CMD_ENABLE, GL_TEXTURE_2D, 1,
    );
    appendQuadDraw(frame1);
    frame1.push(CMD_ENABLE, GL_TEXTURE_2D, 0);
    imp.gl_exec(0, writeCmdBuf(mem, 0, frame1));

    // 3. Frame 2 (first menu frame after loading, NO CreateTexture() reset between frames!):
    //    Bind e_FBO -> e_Clear -> untextured fill quad -> tex param / upload -> textured menu draw -> blit e_Frame!
    const frame2a: number[] = [
      CMD_BIND_FBO, FBO_ID,
      CMD_CLEAR, GL_COLOR_BUFFER_BIT,
      CMD_ENABLE, GL_TEXTURE_2D, 0,
    ];
    appendQuadDraw(frame2a); // untextured draw while Pascal's boundTexId is still e_Frame
    frame2a.push(CMD_TEX_PARAM, EXTRA_TEX_ID, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
    imp.gl_exec(0, writeCmdBuf(mem, 0, frame2a));

    // Upload a texture mid-frame while e_FBO is bound and Pascal's boundTexId is still e_Frame
    const pxOffset = 4096;
    new Uint8Array(mem.buffer, pxOffset, 16).fill(255);
    imp.gl_tex_image_2d(EXTRA_TEX_ID, 0, 0x1908, 2, 2, 0x1908, pxOffset);
    imp.gl_tex_sub_image_2d(EXTRA_TEX_ID, 0, 0, 0, 2, 2, 0x1908, pxOffset);
    // Must NEVER restore e_Frame back onto TEXTURE0 while e_FBO is bound
    expect(gl._getBoundTex()).toBeNull();

    const frame2b: number[] = [
      // Even an explicit untextured draw after uploads must not hit a feedback loop
      CMD_ENABLE, GL_TEXTURE_2D, 0,
    ];
    appendQuadDraw(frame2b);
    frame2b.push(
      // Now bind menu background texture & draw, then blit e_Frame onto default FBO (0)
      CMD_BIND_TEXTURE, MENU_BG_TEX_ID,
      CMD_ENABLE, GL_TEXTURE_2D, 1,
    );
    appendQuadDraw(frame2b);
    frame2b.push(
      CMD_ENABLE, GL_TEXTURE_2D, 0,
      CMD_BIND_FBO, 0,
      CMD_BIND_TEXTURE, FRAME_TEX_ID,
      CMD_ENABLE, GL_TEXTURE_2D, 1,
    );
    appendQuadDraw(frame2b);
    frame2b.push(CMD_ENABLE, GL_TEXTURE_2D, 0);
    imp.gl_exec(0, writeCmdBuf(mem, 0, frame2b));

    // Strict Firefox/ANGLE validator must report ZERO feedback violations across the entire sequence
    expect(gl._feedbackViolations).toEqual([]);
    // All 6 drawArrays calls (frame1: 2, frame2a: 1, frame2b: 3) must have executed
    expect(gl.drawArrays).toHaveBeenCalledTimes(6);
    expect(gl.clear).toHaveBeenCalledTimes(2);
  });

  it('uses preserveDrawingBuffer: false, falls back on powerPreference, and re-blits cleanly in captureCanvasPng()', () => {
    const { canvas, gl, getContext } = createMockWebGL2({ failHighPerf: true });
    const host = new WebGL2Host(canvas);
    const mem = new WebAssembly.Memory({ initial: 1 });
    host.setMemory(mem);
    const imp = host.createImports() as Record<string, (...args: any[]) => any>;

    imp.gl_init();

    // First attempt used high-performance + preserveDrawingBuffer: false; fallback omitted powerPreference
    expect(getContext).toHaveBeenCalledTimes(2);
    expect(getContext.mock.calls[0][1]).toMatchObject({
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    expect(getContext.mock.calls[1][1]).toMatchObject({
      preserveDrawingBuffer: false,
    });
    expect(getContext.mock.calls[1][1]).not.toHaveProperty('powerPreference');

    // Attach texture #1 to FBO #1 and perform a blit to FBO 0 so lastBlitTexId is recorded
    imp.gl_fbo_tex2d(1, GL_COLOR_ATTACHMENT0, 1, 0);
    const blitWords: number[] = [
      CMD_VIEWPORT, 0, 0, 800, 600,
      CMD_SCISSOR, 10, 20, 400, 300,
      CMD_ENABLE, GL_SCISSOR_TEST, 1,
      CMD_ENABLE, GL_BLEND, 1,
      CMD_ENABLE, GL_ALPHA_TEST, 1,
      CMD_BIND_FBO, 0,
      CMD_BIND_TEXTURE, 1,
      CMD_ENABLE, GL_TEXTURE_2D, 1,
    ];
    appendQuadDraw(blitWords);
    blitWords.push(CMD_ENABLE, GL_TEXTURE_2D, 0, CMD_BIND_FBO, 1);
    imp.gl_exec(0, writeCmdBuf(mem, 0, blitWords));

    const drawsBefore = gl.drawArrays.mock.calls.length;
    const png = host.captureCanvasPng();
    expect(png).toBe('data:image/png;base64,MOCK_PNG');
    expect(gl.drawArrays).toHaveBeenCalledTimes(drawsBefore + 1);
    expect(canvas.toDataURL).toHaveBeenCalledWith('image/png');
    // Must restore previously bound FBO (#1) without triggering a feedback loop
    expect(gl._getBoundFbo()).not.toBeNull();
    expect(gl._getBoundTex()).toBeNull();
    expect(gl._feedbackViolations).toEqual([]);
    // Must restore viewport, scissor, blend, scissor test, alpha test
    expect(gl.viewport).toHaveBeenLastCalledWith(0, 0, 800, 600);
    expect(gl.scissor).toHaveBeenLastCalledWith(10, 20, 400, 300);
    expect(gl.enable).toHaveBeenCalledWith(gl.SCISSOR_TEST);
    expect(gl.enable).toHaveBeenCalledWith(gl.BLEND);
  });

  it('handles webglcontextlost and webglcontextrestored cleanly', () => {
    const { canvas, gl } = createMockWebGL2();
    const onLost = vi.fn();
    const onRestored = vi.fn();
    const host = new WebGL2Host(canvas, { onContextLost: onLost, onContextRestored: onRestored });
    const mem = new WebAssembly.Memory({ initial: 1 });
    host.setMemory(mem);
    const imp = host.createImports() as Record<string, (...args: any[]) => any>;

    imp.gl_init();
    expect(gl.createProgram).toHaveBeenCalledTimes(1);

    // Simulate context loss
    const preventDefault = vi.fn();
    gl._setContextLost(true);
    canvas._dispatch('webglcontextlost', { preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(host.captureCanvasPng()).toBe('');

    // Drawing / clearing while context is lost must be safely skipped
    const words: number[] = [CMD_CLEAR, GL_COLOR_BUFFER_BIT];
    appendQuadDraw(words);
    imp.gl_exec(0, writeCmdBuf(mem, 0, words));
    expect(gl.clear).not.toHaveBeenCalled();
    expect(gl.drawArrays).not.toHaveBeenCalled();
    expect(imp.gl_check_fbo(1)).toBe(0);

    // Simulate context restore
    gl._setContextLost(false);
    canvas._dispatch('webglcontextrestored');
    expect(gl.createProgram).toHaveBeenCalledTimes(2);
    expect(onRestored).toHaveBeenCalledTimes(1);

    // Subsequent commands execute normally again
    imp.gl_exec(0, writeCmdBuf(mem, 0, words));
    expect(gl.clear).toHaveBeenCalledTimes(1);
    expect(gl.drawArrays).toHaveBeenCalledTimes(1);

    imp.gl_quit();
    expect(canvas.removeEventListener).toHaveBeenCalledWith('webglcontextlost', expect.any(Function), false);
    expect(canvas.removeEventListener).toHaveBeenCalledWith('webglcontextrestored', expect.any(Function), false);
  });

  it('expands RGB textures to RGBA8 and resets all JS state mirrors on quit()', () => {
    const { canvas, gl } = createMockWebGL2();
    const host = new WebGL2Host(canvas);
    const mem = new WebAssembly.Memory({ initial: 1 });
    host.setMemory(mem);
    const imp = host.createImports() as Record<string, (...args: any[]) => any>;

    imp.gl_init();
    const u8 = new Uint8Array(mem.buffer);
    // 2x1 RGB pixels: [255, 0, 128, 10, 20, 30]
    u8.set([255, 0, 128, 10, 20, 30], 1024);
    imp.gl_tex_image_2d(5, 0, 0x1907, 2, 1, 0x1907, 1024);

    expect(gl.texImage2D).toHaveBeenCalledTimes(1);
    const uploaded = gl.texImage2D.mock.calls[0][8] as Uint8Array;
    expect(Array.from(uploaded)).toEqual([255, 0, 128, 255, 10, 20, 30, 255]);

    // Quit must delete GPU resources, reset GL pipeline bindings and clear JS state mirrors
    imp.gl_quit();
    expect(gl.deleteTexture).toHaveBeenCalled();
    expect(gl.deleteProgram).toHaveBeenCalled();
    expect(gl.deleteVertexArray).toHaveBeenCalled();
    expect(gl.deleteBuffer).toHaveBeenCalled();
    expect(gl.bindFramebuffer).toHaveBeenCalledWith(gl.FRAMEBUFFER, null);
    expect(gl.bindTexture).toHaveBeenCalledWith(gl.TEXTURE_2D, null);
    expect(gl.useProgram).toHaveBeenCalledWith(null);
    expect(gl.disable).toHaveBeenCalledWith(gl.BLEND);
    expect(gl.disable).toHaveBeenCalledWith(gl.SCISSOR_TEST);
    expect(gl.colorMask).toHaveBeenCalledWith(true, true, true, true);
    const anyHost = host as unknown as Record<string, any>;
    expect(anyHost.textures.size).toBe(0);
    expect(anyHost.fbos.size).toBe(0);
    expect(anyHost.rbos.size).toBe(0);
    expect(anyHost.fboAttachments.size).toBe(0);
    expect(anyHost.program).toBeNull();
    expect(anyHost.vao).toBeNull();
    expect(anyHost.vbo).toBeNull();
    expect(anyHost.gl).toBeNull();
    expect(anyHost.tex2DEnabled).toBe(false);
    expect(anyHost.alphaFunc).toBe(0x0207);
    expect(anyHost.alphaRef).toBe(0.0);
    expect(anyHost.pointSize).toBe(1.0);
    expect(anyHost.boundTexId).toBe(0);
    expect(anyHost.glBoundTexId).toBe(0);
    expect(anyHost.boundFboId).toBe(0);
    expect(anyHost.lastBlitTexId).toBe(0);

    // Re-init after quit succeeds cleanly
    imp.gl_init();
    expect(gl.createProgram).toHaveBeenCalledTimes(2);
  });

  it('clears FBO attachment tracking and restores default FBO when deleting the active FBO', () => {
    const { canvas, gl } = createMockWebGL2();
    const host = new WebGL2Host(canvas);
    const mem = new WebAssembly.Memory({ initial: 1 });
    host.setMemory(mem);
    const imp = host.createImports() as Record<string, (...args: any[]) => any>;

    imp.gl_init();
    imp.gl_fbo_tex2d(2, GL_COLOR_ATTACHMENT0, 9, 0);
    imp.gl_exec(0, writeCmdBuf(mem, 0, [CMD_BIND_FBO, 2, CMD_SET_MVP, ...new Array(16).fill(0)]));
    expect(gl._getBoundFbo()).not.toBeNull();

    imp.gl_delete_fbo(2);
    expect(gl._getBoundFbo()).toBeNull();
    // Binding texture #9 after FBO #2 was deleted should now work normally
    imp.gl_exec(0, writeCmdBuf(mem, 0, [CMD_BIND_TEXTURE, 9]));
    expect(gl._getBoundTex()).not.toBeNull();
    expect(gl._feedbackViolations).toEqual([]);
  });
});
