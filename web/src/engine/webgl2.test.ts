import { describe, expect, it, vi } from 'vitest';
import { WebGL2Host } from './webgl2';

function createMockWebGL2() {
  let nextId = 1;
  let boundFbo: unknown = null;
  let boundTex: unknown = null;
  const fboBindHistory: unknown[] = [];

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
    uniform1i: vi.fn(),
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
    bindTexture: vi.fn((_t, obj) => { boundTex = obj; }),
    texParameteri: vi.fn(),
    texImage2D: vi.fn(),
    texSubImage2D: vi.fn(),
    deleteTexture: vi.fn(),
    createFramebuffer: vi.fn(() => ({ kind: 'fbo', id: nextId++ })),
    bindFramebuffer: vi.fn((_t, obj) => {
      boundFbo = obj;
      fboBindHistory.push(obj);
    }),
    framebufferTexture2D: vi.fn(),
    framebufferRenderbuffer: vi.fn(),
    checkFramebufferStatus: vi.fn(() => 0x8cd5),
    deleteFramebuffer: vi.fn(),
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
    clear: vi.fn(),
    drawArrays: vi.fn(),
    colorMask: vi.fn(),
    stencilFunc: vi.fn(),
    stencilOp: vi.fn(),
    stencilMask: vi.fn(),
    readPixels: vi.fn(),

    _getBoundFbo: () => boundFbo,
    _getBoundTex: () => boundTex,
    _fboBindHistory: fboBindHistory,
  };

  const canvas = {
    width: 800,
    height: 600,
    getContext: vi.fn(() => gl),
  } as unknown as HTMLCanvasElement;

  return { canvas, gl };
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
    imp.gl_fbo_tex2d(7, 0x8ce0, 11, 0);
    expect(gl._getBoundFbo()).toBeNull();

    imp.gl_rbo_storage(3, 0x88f0, 640, 480);
    imp.gl_fbo_rbo(7, 0x821a, 3);
    expect(gl._getBoundFbo()).toBeNull();

    const status = imp.gl_check_fbo(7);
    expect(status).toBe(gl.FRAMEBUFFER_COMPLETE);
    expect(gl._getBoundFbo()).toBeNull();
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
    expect(anyHost.program).toBeNull();
    expect(anyHost.vao).toBeNull();
    expect(anyHost.vbo).toBeNull();
    expect(anyHost.gl).toBeNull();
    expect(anyHost.tex2DEnabled).toBe(false);
    expect(anyHost.alphaFunc).toBe(0x0207);
    expect(anyHost.alphaRef).toBe(0.0);
    expect(anyHost.pointSize).toBe(1.0);
    expect(anyHost.boundTexId).toBe(0);
    expect(anyHost.boundFboId).toBe(0);

    // Re-init after quit succeeds cleanly
    imp.gl_init();
    expect(gl.createProgram).toHaveBeenCalledTimes(2);
  });
});
