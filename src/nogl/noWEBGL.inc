(* Copyright (C) 2016 - The Doom2D.org team & involved community members <http://www.doom2d.org>.
 * This file is part of Doom2D Forever.
 *
 * This program is free software: you can redistribute it and/or modify it under the terms of
 * the GNU General Public License as published by the Free Software Foundation, version 3 of
 * the License ONLY.
 *
 * This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY;
 * without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 * See the GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License along with this program.
 * If not, see <http://www.gnu.org/licenses/>.
 *)

implementation

uses Math;

const
  CMD_BUF_WORDS     = 65536; // 256 KB 4-byte-aligned command buffer
  MAT_STACK_DEPTH   = 16;

  CMD_VIEWPORT      = 1;
  CMD_SCISSOR       = 2;
  CMD_CLEAR_COLOR   = 3;
  CMD_CLEAR         = 4;
  CMD_ENABLE        = 5;
  CMD_BLEND_FUNC    = 6;
  CMD_ALPHA_FUNC    = 7;
  CMD_BIND_TEXTURE  = 8;
  CMD_BIND_FBO      = 9;
  CMD_STENCIL_MASK  = 10;
  CMD_STENCIL_FUNC  = 11;
  CMD_STENCIL_OP    = 12;
  CMD_COLOR_MASK    = 13;
  CMD_POINT_SIZE    = 14;
  CMD_LINE_WIDTH    = 15;
  CMD_SET_MVP       = 16;
  CMD_DRAW_TRIS     = 17;
  CMD_DRAW_LINES    = 18;
  CMD_DRAW_POINTS   = 19;
  CMD_TEX_PARAM     = 20;

type
  TMat4 = array [0..15] of Single;
  PMat4 = ^TMat4;

  TVertex = packed record
    x, y: Single;
    u, v: Single;
    rgba: LongWord;
  end;

procedure web_gl_init(); cdecl; external 'd2df_web' name 'gl_init';
procedure web_gl_quit(); cdecl; external 'd2df_web' name 'gl_quit';
procedure web_gl_exec(buf: Pointer; wordCount: cint); cdecl; external 'd2df_web' name 'gl_exec';
procedure web_gl_tex_image_2d(texId: cuint; level, internalFmt, w, h, fmt: cint; pixels: Pointer); cdecl; external 'd2df_web' name 'gl_tex_image_2d';
procedure web_gl_tex_sub_image_2d(texId: cuint; level, x, y, w, h, fmt: cint; pixels: Pointer); cdecl; external 'd2df_web' name 'gl_tex_sub_image_2d';
procedure web_gl_delete_texture(texId: cuint); cdecl; external 'd2df_web' name 'gl_delete_texture';
procedure web_gl_fbo_tex2d(fboId, attachment, texId: cuint; level: cint); cdecl; external 'd2df_web' name 'gl_fbo_tex2d';
procedure web_gl_fbo_rbo(fboId, attachment, rboId: cuint); cdecl; external 'd2df_web' name 'gl_fbo_rbo';
procedure web_gl_rbo_storage(rboId, internalFmt: cuint; w, h: cint); cdecl; external 'd2df_web' name 'gl_rbo_storage';
function  web_gl_check_fbo(fboId: cuint): cuint; cdecl; external 'd2df_web' name 'gl_check_fbo';
procedure web_gl_delete_fbo(fboId: cuint); cdecl; external 'd2df_web' name 'gl_delete_fbo';
procedure web_gl_delete_rbo(rboId: cuint); cdecl; external 'd2df_web' name 'gl_delete_rbo';
procedure web_gl_read_pixels(x, y, w, h: cint; fmt: cuint; pixels: Pointer); cdecl; external 'd2df_web' name 'gl_read_pixels';

var
  cmdBuf: array [0..CMD_BUF_WORDS - 1] of LongWord;
  cmdPos: Integer = 0;

  projStack: array [0..MAT_STACK_DEPTH - 1] of TMat4;
  mvStack: array [0..MAT_STACK_DEPTH - 1] of TMat4;
  projTop: Integer = 0;
  mvTop: Integer = 0;
  curMatMode: GLenum = GL_MODELVIEW;
  mvpDirty: Boolean = True;

  primMode: GLenum = 0;
  inBegin: Boolean = False;
  primVerts: array of TVertex;
  primCount: Integer = 0;
  curU: Single = 0.0;
  curV: Single = 0.0;
  curRGBA: LongWord = $FFFFFFFF;

  nextTexId: GLuint = 1;
  nextFboId: GLuint = 1;
  nextRboId: GLuint = 1;
  texAlive: array of Boolean;

  boundTex: GLuint = 0;
  boundFbo: GLuint = 0;
  boundRbo: GLuint = 0;

  stBlend: Boolean = False;
  stTex2D: Boolean = False;
  stScissor: Boolean = False;
  stStencil: Boolean = False;
  stAlphaTest: Boolean = False;
  stDepthTest: Boolean = False;
  stViewport: array [0..3] of GLint = (0, 0, 640, 480);
  stScissorBox: array [0..3] of GLint = (0, 0, 640, 480);

const
  STR_VENDOR: PChar = 'WebGL2';
  STR_RENDERER: PChar = 'Doom2D Forever WebGL2 Batcher';
  STR_VERSION: PChar = 'WebGL 2.0 (OpenGL ES 3.0)';
  STR_GLSL: PChar = 'OpenGL ES GLSL ES 3.00';
  STR_EXTENSIONS: PChar = 'GL_ARB_texture_non_power_of_two GL_OES_texture_npot GL_OES_framebuffer_object';

function FloatToU32(f: Single): LongWord; inline;
begin
  Move(f, Result, 4);
end;

procedure FlushCmdBuf;
begin
  if cmdPos > 0 then
  begin
    web_gl_exec(@cmdBuf[0], cmdPos);
    cmdPos := 0;
  end;
end;

procedure EnsureCmdSpace(words: Integer); inline;
begin
  if cmdPos + words > CMD_BUF_WORDS then
    FlushCmdBuf;
end;

procedure PushU32(v: LongWord); inline;
begin
  cmdBuf[cmdPos] := v;
  Inc(cmdPos);
end;

procedure PushI32(v: LongInt); inline;
begin
  cmdBuf[cmdPos] := LongWord(v);
  Inc(cmdPos);
end;

procedure PushF32(v: Single); inline;
begin
  cmdBuf[cmdPos] := FloatToU32(v);
  Inc(cmdPos);
end;

procedure MatIdentity(var m: TMat4);
begin
  FillChar(m, SizeOf(m), 0);
  m[0] := 1.0;
  m[5] := 1.0;
  m[10] := 1.0;
  m[15] := 1.0;
end;

procedure MatMul(const a, b: TMat4; out r: TMat4);
var
  col, row: Integer;
begin
  for col := 0 to 3 do
    for row := 0 to 3 do
      r[col * 4 + row] :=
        a[0 * 4 + row] * b[col * 4 + 0] +
        a[1 * 4 + row] * b[col * 4 + 1] +
        a[2 * 4 + row] * b[col * 4 + 2] +
        a[3 * 4 + row] * b[col * 4 + 3];
end;

function CurMatPtr: PMat4; inline;
begin
  if curMatMode = GL_PROJECTION then
    Result := @projStack[projTop]
  else
    Result := @mvStack[mvTop];
end;

procedure EmitMVP;
var
  mvp: TMat4;
  i: Integer;
begin
  if not mvpDirty then Exit;
  MatMul(projStack[projTop], mvStack[mvTop], mvp);
  EnsureCmdSpace(17);
  PushU32(CMD_SET_MVP);
  for i := 0 to 15 do
    PushF32(mvp[i]);
  mvpDirty := False;
end;

////////////////////////////////////////////////////////////////////////////////////////////////////
// OpenGL State & Queries
////////////////////////////////////////////////////////////////////////////////////////////////////

procedure glEnable(cap: GLenum);
begin
  case cap of
    GL_BLEND:        stBlend := True;
    GL_TEXTURE_2D:   stTex2D := True;
    GL_SCISSOR_TEST: stScissor := True;
    GL_STENCIL_TEST: stStencil := True;
    GL_ALPHA_TEST:   stAlphaTest := True;
    GL_DEPTH_TEST:   stDepthTest := True;
  end;
  EnsureCmdSpace(3);
  PushU32(CMD_ENABLE);
  PushU32(cap);
  PushU32(1);
end;

procedure glDisable(cap: GLenum);
begin
  case cap of
    GL_BLEND:        stBlend := False;
    GL_TEXTURE_2D:   stTex2D := False;
    GL_SCISSOR_TEST: stScissor := False;
    GL_STENCIL_TEST: stStencil := False;
    GL_ALPHA_TEST:   stAlphaTest := False;
    GL_DEPTH_TEST:   stDepthTest := False;
  end;
  EnsureCmdSpace(3);
  PushU32(CMD_ENABLE);
  PushU32(cap);
  PushU32(0);
end;

function glIsEnabled(cap: GLenum): GLboolean;
begin
  case cap of
    GL_BLEND:        Result := Ord(stBlend);
    GL_TEXTURE_2D:   Result := Ord(stTex2D);
    GL_SCISSOR_TEST: Result := Ord(stScissor);
    GL_STENCIL_TEST: Result := Ord(stStencil);
    GL_ALPHA_TEST:   Result := Ord(stAlphaTest);
    GL_DEPTH_TEST:   Result := Ord(stDepthTest);
    else             Result := GL_FALSE;
  end;
end;

function glIsTexture(texture: GLuint): GLboolean;
begin
  if (texture > 0) and (Integer(texture) < Length(texAlive)) and texAlive[texture] then
    Result := GL_TRUE
  else
    Result := GL_FALSE;
end;

function glGetString(name: GLenum): PChar;
begin
  case name of
    GL_VENDOR:                   Result := STR_VENDOR;
    GL_RENDERER:                 Result := STR_RENDERER;
    GL_VERSION:                  Result := STR_VERSION;
    GL_SHADING_LANGUAGE_VERSION: Result := STR_GLSL;
    GL_EXTENSIONS:               Result := STR_EXTENSIONS;
    else                         Result := '';
  end;
end;

function glGetError: GLenum;
begin
  Result := GL_NO_ERROR;
end;

procedure glClearColor(red, green, blue, alpha: GLclampf);
begin
  EnsureCmdSpace(5);
  PushU32(CMD_CLEAR_COLOR);
  PushF32(red);
  PushF32(green);
  PushF32(blue);
  PushF32(alpha);
end;

procedure glClear(mask: GLbitfield);
begin
  EnsureCmdSpace(2);
  PushU32(CMD_CLEAR);
  PushU32(mask);
end;

procedure glAlphaFunc(func: GLenum; ref: GLclampf);
begin
  EnsureCmdSpace(3);
  PushU32(CMD_ALPHA_FUNC);
  PushU32(func);
  PushF32(ref);
end;

procedure glBlendFunc(sfactor, dfactor: GLenum);
begin
  EnsureCmdSpace(3);
  PushU32(CMD_BLEND_FUNC);
  PushU32(sfactor);
  PushU32(dfactor);
end;

procedure glPointSize(size: GLfloat);
begin
  EnsureCmdSpace(2);
  PushU32(CMD_POINT_SIZE);
  PushF32(size);
end;

procedure glLineWidth(width: GLfloat);
begin
  EnsureCmdSpace(2);
  PushU32(CMD_LINE_WIDTH);
  PushF32(width);
end;

procedure glGetIntegerv(pname: GLenum; params: PGLint);
begin
  if params = nil then Exit;
  case pname of
    GL_VIEWPORT:
      begin
        params[0] := stViewport[0];
        params[1] := stViewport[1];
        params[2] := stViewport[2];
        params[3] := stViewport[3];
      end;
    GL_SCISSOR_BOX:
      begin
        params[0] := stScissorBox[0];
        params[1] := stScissorBox[1];
        params[2] := stScissorBox[2];
        params[3] := stScissorBox[3];
      end;
    GL_FRAMEBUFFER_BINDING:
      params[0] := GLint(boundFbo);
    GL_RENDERBUFFER_BINDING:
      params[0] := GLint(boundRbo);
    GL_MAX_RENDERBUFFER_SIZE:
      params[0] := 4096;
    else
      params[0] := 0;
  end;
end;

procedure glFlush;
begin
  FlushCmdBuf;
end;

procedure glFinish;
begin
  FlushCmdBuf;
end;

////////////////////////////////////////////////////////////////////////////////////////////////////
// Immediate-Mode Primitive Capture & Batching
////////////////////////////////////////////////////////////////////////////////////////////////////

procedure glBegin(mode: GLenum);
begin
  primMode := mode;
  primCount := 0;
  inBegin := True;
end;

procedure PushPrimVertex(x, y: Single); inline;
var
  cap: Integer;
begin
  if not inBegin then Exit;
  if primCount >= Length(primVerts) then
  begin
    cap := Length(primVerts);
    if cap < 256 then cap := 256 else cap := cap * 2;
    SetLength(primVerts, cap);
  end;
  primVerts[primCount].x := x;
  primVerts[primCount].y := y;
  primVerts[primCount].u := curU;
  primVerts[primCount].v := curV;
  primVerts[primCount].rgba := curRGBA;
  Inc(primCount);
end;

procedure EmitVertex(const v: TVertex); inline;
begin
  PushF32(v.x);
  PushF32(v.y);
  PushF32(v.u);
  PushF32(v.v);
  PushU32(v.rgba);
end;

procedure glEnd;
var
  i, qCount, batchQuads, maxBatch, idx, vCount, offset, chunk: Integer;
begin
  if not inBegin then Exit;
  inBegin := False;
  if primCount = 0 then Exit;

  EmitMVP;

  if primMode = GL_QUADS then
  begin
    qCount := primCount div 4;
    if qCount <= 0 then Exit;
    maxBatch := (CMD_BUF_WORDS - 64) div (6 * 5);
    idx := 0;
    while idx < qCount do
    begin
      batchQuads := qCount - idx;
      if batchQuads > maxBatch then batchQuads := maxBatch;
      vCount := batchQuads * 6;
      EnsureCmdSpace(2 + vCount * 5);
      PushU32(CMD_DRAW_TRIS);
      PushU32(LongWord(vCount));
      for i := idx to idx + batchQuads - 1 do
      begin
        EmitVertex(primVerts[i * 4 + 0]);
        EmitVertex(primVerts[i * 4 + 1]);
        EmitVertex(primVerts[i * 4 + 2]);
        EmitVertex(primVerts[i * 4 + 0]);
        EmitVertex(primVerts[i * 4 + 2]);
        EmitVertex(primVerts[i * 4 + 3]);
      end;
      Inc(idx, batchQuads);
    end;
  end
  else if primMode = GL_LINES then
  begin
    vCount := (primCount div 2) * 2;
    if vCount <= 0 then Exit;
    maxBatch := ((CMD_BUF_WORDS - 64) div 5) and (not 1);
    offset := 0;
    while offset < vCount do
    begin
      chunk := vCount - offset;
      if chunk > maxBatch then chunk := maxBatch;
      EnsureCmdSpace(2 + chunk * 5);
      PushU32(CMD_DRAW_LINES);
      PushU32(LongWord(chunk));
      for i := offset to offset + chunk - 1 do
        EmitVertex(primVerts[i]);
      Inc(offset, chunk);
    end;
  end
  else if primMode = GL_POINTS then
  begin
    maxBatch := (CMD_BUF_WORDS - 64) div 5;
    offset := 0;
    while offset < primCount do
    begin
      chunk := primCount - offset;
      if chunk > maxBatch then chunk := maxBatch;
      EnsureCmdSpace(2 + chunk * 5);
      PushU32(CMD_DRAW_POINTS);
      PushU32(LongWord(chunk));
      for i := offset to offset + chunk - 1 do
        EmitVertex(primVerts[i]);
      Inc(offset, chunk);
    end;
  end;
  primCount := 0;
end;

procedure glVertex2f(x, y: GLfloat);
begin
  PushPrimVertex(x, y);
end;

procedure glVertex2i(x, y: GLint);
begin
  PushPrimVertex(Single(x), Single(y));
end;

procedure glColor4ub(red, green, blue, alpha: GLubyte);
begin
  curRGBA := LongWord(red) or
             (LongWord(green) shl 8) or
             (LongWord(blue) shl 16) or
             (LongWord(alpha) shl 24);
end;

procedure glColor3ub(red, green, blue: GLubyte);
begin
  curRGBA := LongWord(red) or
             (LongWord(green) shl 8) or
             (LongWord(blue) shl 16) or
             $FF000000;
end;

procedure glColor4f(red, green, blue, alpha: GLfloat);
  function ClampByte(v: Single): Byte; inline;
  var
    n: Integer;
  begin
    n := Round(v * 255.0);
    if n < 0 then n := 0
    else if n > 255 then n := 255;
    Result := Byte(n);
  end;
begin
  glColor4ub(ClampByte(red), ClampByte(green), ClampByte(blue), ClampByte(alpha));
end;

procedure glTexCoord2f(s, t: GLfloat);
begin
  curU := s;
  curV := t;
end;

procedure glTexCoord2i(s, t: GLint);
begin
  curU := Single(s);
  curV := Single(t);
end;

procedure glReadPixels(x, y: GLint; width, height: GLsizei; format, atype: GLenum; pixels: Pointer);
begin
  if pixels = nil then Exit;
  FlushCmdBuf;
  web_gl_read_pixels(x, y, width, height, format, pixels);
end;

////////////////////////////////////////////////////////////////////////////////////////////////////
// Matrix Stack
////////////////////////////////////////////////////////////////////////////////////////////////////

procedure glLoadIdentity;
begin
  MatIdentity(CurMatPtr^);
  mvpDirty := True;
end;

procedure glMatrixMode(mode: GLenum);
begin
  curMatMode := mode;
end;

procedure glLoadMatrixd(const m: PGLdouble);
var
  i: Integer;
  dst: PMat4;
begin
  if m = nil then Exit;
  dst := CurMatPtr;
  for i := 0 to 15 do
    dst^[i] := Single(m[i]);
  mvpDirty := True;
end;

procedure glPushMatrix;
begin
  if curMatMode = GL_PROJECTION then
  begin
    if projTop < MAT_STACK_DEPTH - 1 then
    begin
      projStack[projTop + 1] := projStack[projTop];
      Inc(projTop);
    end;
  end
  else
  begin
    if mvTop < MAT_STACK_DEPTH - 1 then
    begin
      mvStack[mvTop + 1] := mvStack[mvTop];
      Inc(mvTop);
    end;
  end;
end;

procedure glPopMatrix;
begin
  if curMatMode = GL_PROJECTION then
  begin
    if projTop > 0 then
      Dec(projTop);
  end
  else
  begin
    if mvTop > 0 then
      Dec(mvTop);
  end;
  mvpDirty := True;
end;

procedure glOrtho(left, right, bottom, top, zNear, zFar: GLdouble);
var
  o, res: TMat4;
  cur: PMat4;
begin
  if (right = left) or (top = bottom) or (zFar = zNear) then Exit;
  MatIdentity(o);
  o[0] := Single(2.0 / (right - left));
  o[5] := Single(2.0 / (top - bottom));
  o[10] := Single(-2.0 / (zFar - zNear));
  o[12] := Single(-(right + left) / (right - left));
  o[13] := Single(-(top + bottom) / (top - bottom));
  o[14] := Single(-(zFar + zNear) / (zFar - zNear));
  cur := CurMatPtr;
  MatMul(cur^, o, res);
  cur^ := res;
  mvpDirty := True;
end;

procedure glTranslatef(x, y, z: GLfloat);
var
  t, res: TMat4;
  cur: PMat4;
begin
  MatIdentity(t);
  t[12] := x;
  t[13] := y;
  t[14] := z;
  cur := CurMatPtr;
  MatMul(cur^, t, res);
  cur^ := res;
  mvpDirty := True;
end;

procedure glRotatef(angle, x, y, z: GLfloat);
var
  rad, c, s, omc, len: Single;
  r, res: TMat4;
  cur: PMat4;
begin
  len := Sqrt(x * x + y * y + z * z);
  if len < 1e-6 then Exit;
  x := x / len;
  y := y / len;
  z := z / len;
  rad := angle * (Pi / 180.0);
  c := Cos(rad);
  s := Sin(rad);
  omc := 1.0 - c;
  MatIdentity(r);
  r[0]  := x * x * omc + c;
  r[1]  := y * x * omc + z * s;
  r[2]  := x * z * omc - y * s;
  r[4]  := x * y * omc - z * s;
  r[5]  := y * y * omc + c;
  r[6]  := y * z * omc + x * s;
  r[8]  := x * z * omc + y * s;
  r[9]  := y * z * omc - x * s;
  r[10] := z * z * omc + c;
  cur := CurMatPtr;
  MatMul(cur^, r, res);
  cur^ := res;
  mvpDirty := True;
end;

procedure glScalef(x, y, z: GLfloat);
var
  s, res: TMat4;
  cur: PMat4;
begin
  MatIdentity(s);
  s[0] := x;
  s[5] := y;
  s[10] := z;
  cur := CurMatPtr;
  MatMul(cur^, s, res);
  cur^ := res;
  mvpDirty := True;
end;

procedure glViewport(x, y: GLint; width, height: GLsizei);
begin
  stViewport[0] := x;
  stViewport[1] := y;
  stViewport[2] := width;
  stViewport[3] := height;
  EnsureCmdSpace(5);
  PushU32(CMD_VIEWPORT);
  PushI32(x);
  PushI32(y);
  PushI32(width);
  PushI32(height);
end;

procedure glScissor(x, y: GLint; width, height: GLsizei);
begin
  stScissorBox[0] := x;
  stScissorBox[1] := y;
  stScissorBox[2] := width;
  stScissorBox[3] := height;
  EnsureCmdSpace(5);
  PushU32(CMD_SCISSOR);
  PushI32(x);
  PushI32(y);
  PushI32(width);
  PushI32(height);
end;

////////////////////////////////////////////////////////////////////////////////////////////////////
// Stencil & Color Mask
////////////////////////////////////////////////////////////////////////////////////////////////////

procedure glStencilMask(mask: GLuint);
begin
  EnsureCmdSpace(2);
  PushU32(CMD_STENCIL_MASK);
  PushU32(mask);
end;

procedure glStencilFunc(func: GLenum; ref: GLint; mask: GLuint);
begin
  EnsureCmdSpace(4);
  PushU32(CMD_STENCIL_FUNC);
  PushU32(func);
  PushI32(ref);
  PushU32(mask);
end;

procedure glStencilOp(fail, zfail, zpass: GLenum);
begin
  EnsureCmdSpace(4);
  PushU32(CMD_STENCIL_OP);
  PushU32(fail);
  PushU32(zfail);
  PushU32(zpass);
end;

procedure glColorMask(red, green, blue, alpha: GLboolean);
begin
  EnsureCmdSpace(5);
  PushU32(CMD_COLOR_MASK);
  PushU32(Ord(red <> 0));
  PushU32(Ord(green <> 0));
  PushU32(Ord(blue <> 0));
  PushU32(Ord(alpha <> 0));
end;

////////////////////////////////////////////////////////////////////////////////////////////////////
// Textures
////////////////////////////////////////////////////////////////////////////////////////////////////

procedure glBindTexture(target: GLenum; texture: GLuint);
begin
  if target <> GL_TEXTURE_2D then Exit;
  boundTex := texture;
  EnsureCmdSpace(2);
  PushU32(CMD_BIND_TEXTURE);
  PushU32(texture);
end;

procedure glGenTextures(n: GLsizei; textures: PGLuint);
var
  i: Integer;
  id: GLuint;
begin
  if (textures = nil) or (n <= 0) then Exit;
  for i := 0 to n - 1 do
  begin
    id := nextTexId;
    Inc(nextTexId);
    if Integer(id) >= Length(texAlive) then
      SetLength(texAlive, Integer(id) + 256);
    texAlive[id] := True;
    textures[i] := id;
  end;
end;

procedure glTexEnvi(target: GLenum; pname: GLenum; param: GLint);
begin
  // GL_MODULATE is always active in our WebGL2 fragment shader.
end;

procedure glTexParameterf(target: GLenum; pname: GLenum; param: GLfloat);
begin
  glTexParameteri(target, pname, Round(param));
end;

procedure glTexParameteri(target: GLenum; pname: GLenum; param: GLint);
begin
  EnsureCmdSpace(4);
  PushU32(CMD_TEX_PARAM);
  PushU32(boundTex);
  PushU32(pname);
  PushI32(param);
end;

procedure glTexImage2D(target: GLenum; level, internalformat: GLint; width, height: GLsizei; border: GLint; format, atype: GLenum; const pixels: Pointer);
begin
  if target <> GL_TEXTURE_2D then Exit;
  FlushCmdBuf;
  web_gl_tex_image_2d(boundTex, level, internalformat, width, height, format, pixels);
end;

procedure glTexSubImage2D(target: GLenum; level, xoffset, yoffset: GLint; width, height: GLsizei; format, atype: GLenum; const pixels: Pointer);
begin
  if target <> GL_TEXTURE_2D then Exit;
  FlushCmdBuf;
  web_gl_tex_sub_image_2d(boundTex, level, xoffset, yoffset, width, height, format, pixels);
end;

procedure glDeleteTextures(n: GLsizei; const textures: PGLuint);
var
  i: Integer;
  id: GLuint;
begin
  if (textures = nil) or (n <= 0) then Exit;
  FlushCmdBuf;
  for i := 0 to n - 1 do
  begin
    id := textures[i];
    if id > 0 then
    begin
      if Integer(id) < Length(texAlive) then
        texAlive[id] := False;
      if boundTex = id then
        boundTex := 0;
      web_gl_delete_texture(id);
    end;
  end;
end;

////////////////////////////////////////////////////////////////////////////////////////////////////
// Framebuffers & Renderbuffers
////////////////////////////////////////////////////////////////////////////////////////////////////

procedure glGenFramebuffers(n: GLsizei; framebuffers: PGLuint);
var
  i: Integer;
begin
  if (framebuffers = nil) or (n <= 0) then Exit;
  for i := 0 to n - 1 do
  begin
    framebuffers[i] := nextFboId;
    Inc(nextFboId);
  end;
end;

procedure glBindFramebuffer(target: GLenum; framebuffer: GLuint);
begin
  boundFbo := framebuffer;
  EnsureCmdSpace(2);
  PushU32(CMD_BIND_FBO);
  PushU32(framebuffer);
end;

procedure glFramebufferTexture2D(target, attachment, textarget: GLenum; texture: GLuint; level: GLint);
begin
  FlushCmdBuf;
  web_gl_fbo_tex2d(boundFbo, attachment, texture, level);
end;

procedure glFramebufferRenderbuffer(target, attachment, rbotarget: GLenum; rbo: GLuint);
begin
  FlushCmdBuf;
  web_gl_fbo_rbo(boundFbo, attachment, rbo);
end;

function glCheckFramebufferStatus(framebuffer: GLenum): GLenum;
begin
  FlushCmdBuf;
  Result := web_gl_check_fbo(boundFbo);
end;

procedure glDeleteFramebuffers(n: GLsizei; const framebuffers: PGLuint);
var
  i: Integer;
begin
  if (framebuffers = nil) or (n <= 0) then Exit;
  FlushCmdBuf;
  for i := 0 to n - 1 do
  begin
    if framebuffers[i] > 0 then
    begin
      if boundFbo = framebuffers[i] then
        boundFbo := 0;
      web_gl_delete_fbo(framebuffers[i]);
    end;
  end;
end;

procedure glGenRenderbuffers(n: GLsizei; renderbuffers: PGLuint);
var
  i: Integer;
begin
  if (renderbuffers = nil) or (n <= 0) then Exit;
  for i := 0 to n - 1 do
  begin
    renderbuffers[i] := nextRboId;
    Inc(nextRboId);
  end;
end;

procedure glBindRenderbuffer(target: GLenum; renderbuffer: GLuint);
begin
  boundRbo := renderbuffer;
end;

procedure glRenderbufferStorage(target, internalformat: GLenum; w, h: GLsizei);
begin
  FlushCmdBuf;
  web_gl_rbo_storage(boundRbo, internalformat, w, h);
end;

procedure glDeleteRenderbuffers(n: GLsizei; const renderbuffers: PGLuint);
var
  i: Integer;
begin
  if (renderbuffers = nil) or (n <= 0) then Exit;
  FlushCmdBuf;
  for i := 0 to n - 1 do
  begin
    if renderbuffers[i] > 0 then
    begin
      if boundRbo = renderbuffers[i] then
        boundRbo := 0;
      web_gl_delete_rbo(renderbuffers[i]);
    end;
  end;
end;

////////////////////////////////////////////////////////////////////////////////////////////////////
// Lifecycle
////////////////////////////////////////////////////////////////////////////////////////////////////

procedure nogl_Init;
begin
  cmdPos := 0;
  projTop := 0;
  mvTop := 0;
  MatIdentity(projStack[0]);
  MatIdentity(mvStack[0]);
  curMatMode := GL_MODELVIEW;
  mvpDirty := True;
  boundTex := 0;
  boundFbo := 0;
  boundRbo := 0;
  web_gl_init();
end;

procedure nogl_Quit;
begin
  FlushCmdBuf;
  web_gl_quit();
end;

function nogl_ExtensionSupported(ext: string): Boolean;
begin
  Result := (ext = 'GL_ARB_texture_non_power_of_two') or
            (ext = 'GL_OES_texture_npot') or
            (ext = 'GL_OES_framebuffer_object');
end;

initialization
  MatIdentity(projStack[0]);
  MatIdentity(mvStack[0]);
