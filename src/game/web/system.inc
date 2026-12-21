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

uses
  SysUtils, Math, ctypes,
  {$INCLUDE ../../nogl/noGLuses.inc}
  e_log, e_graphics, e_input, {$IFDEF ENABLE_SOUND}e_sound,{$ENDIF}
  g_main, g_basic, g_options, g_language,
  g_window, g_console, g_game, g_net, g_menu, g_gui, g_touch;

const
  WEB_EV_KEYDOWN     = 1;
  WEB_EV_KEYUP       = 2;
  WEB_EV_TEXT        = 3;
  WEB_EV_RESIZE      = 4;
  WEB_EV_BLUR        = 5;
  WEB_EV_FOCUS       = 6;
  WEB_EV_QUIT        = 7;
  WEB_EV_JOY_BUTTON  = 8;
  WEB_EV_JOY_AXIS    = 9;
  WEB_EV_JOY_DEVICE  = 10;
  WEB_EV_VKEY        = 11;

procedure web_sys_init(); cdecl; external 'd2df_web' name 'sys_init';
procedure web_sys_final(); cdecl; external 'd2df_web' name 'sys_final';
procedure web_sys_set_mode(w, h, fullscreen: cint); cdecl; external 'd2df_web' name 'sys_set_mode';
procedure web_sys_get_canvas_size(w, h: pcint); cdecl; external 'd2df_web' name 'sys_get_canvas_size';
function  web_sys_get_ticks(): cdouble; cdecl; external 'd2df_web' name 'sys_get_ticks';
function  web_sys_poll_event(evType, a, b, c: pcint): cint; cdecl; external 'd2df_web' name 'sys_poll_event';
procedure web_sys_yield(ms: cint); cdecl; external 'd2df_web' name 'sys_yield';
procedure web_sys_set_title(title: PChar); cdecl; external 'd2df_web' name 'sys_set_title';
procedure web_sys_set_vsync(yes: cint); cdecl; external 'd2df_web' name 'sys_set_vsync';
function  web_sys_poll_cmd(buf: PAnsiChar; maxLen: cint): cint; cdecl; external 'd2df_web' name 'sys_poll_cmd';

var
  webWindowInited: Boolean = False;
  webSizeApplied: Boolean = False;
  webQuitRequested: Boolean = False;

////////////////////////////////////////////////////////////////////////////////////////////////////

procedure UpdateSize (w, h: Integer);
begin
  if w < 1 then w := 1;
  if h < 1 then h := 1;
  if webSizeApplied and (w = gWinSizeX) and (h = gWinSizeY) then
    Exit;

  gWinSizeX := w;
  gWinSizeY := h;
  gRC_Width := w;
  gRC_Height := h;

  if glRenderToFBO then
  begin
    w := Round(w / r_pixel_scale);
    h := Round(h / r_pixel_scale);
    if w < 1 then w := 1;
    if h < 1 then h := 1;
    if not e_ResizeFramebuffer(w, h) then
    begin
      e_LogWriteln('GL: could not create framebuffer, falling back to --no-fbo');
      glRenderToFBO := False;
      w := gWinSizeX;
      h := gWinSizeY;
    end;
  end;

  gScreenWidth := w;
  gScreenHeight := h;

  e_ResizeWindow(w, h);
  e_InitGL();
  g_Game_SetupScreenSize();
  g_Menu_Reset();
  g_Game_ClearLoading();
  webSizeApplied := True;
end;

procedure HandleWebKey (scancode: Integer; down, isRepeat: Boolean);
begin
  if (scancode <= 0) or (scancode >= e_MaxKbdKeys) then
    Exit;

  if not isRepeat then
  begin
    if g_dbg_input then
      e_LogWritefln('Web Input: key press=%s, scancode=%s', [down, scancode]);
    e_KeyUpDown(scancode, down);
    g_Console_ProcessBind(scancode, down);
  end
  else if down then
  begin
    if g_dbg_input then
      e_LogWritefln('Web Input: keyrep scancode=%s', [scancode]);
    g_Console_ProcessBindRepeat(scancode);
  end;
end;

procedure HandleWebText (codepoint: Integer);
var
  ch: UnicodeChar;
  sch: AnsiChar;
begin
  if (codepoint <= 0) or (codepoint > $FFFF) then
    Exit;
  ch := UnicodeChar(codepoint);
  sch := AnsiChar(wchar2win(ch));
  if IsValid1251(Word(ch)) and IsPrintable1251(ch) then
    CharPress(sch);
end;

procedure HandleWebVKey (vkeyOffset: Integer; down: Boolean);
var
  key: Integer;
begin
  if (vkeyOffset < 0) or (vkeyOffset >= e_MaxVirtKeys) then
    Exit;
  key := VK_FIRSTKEY + vkeyOffset;
  if g_dbg_input then
    e_LogWritefln('Web Input: vkey press=%s, vkey=%s', [down, key]);
  e_KeyUpDown(key, down);
  g_Console_ProcessBind(key, down);
end;

procedure HandleWebJoyButton (joyId, btn, down: Integer);
var
  key: Integer;
begin
  if (joyId >= 0) and (joyId < e_MaxJoys) and (btn >= 0) and (btn < e_MaxJoyBtns) then
  begin
    key := e_JoyButtonToKey(joyId, btn);
    e_KeyUpDown(key, down <> 0);
    g_Console_ProcessBind(key, down <> 0);
  end;
end;

procedure HandleWebJoyAxis (joyId, axis, val: Integer);
var
  key, minuskey: Integer;
begin
  if (joyId >= 0) and (joyId < e_MaxJoys) and (axis >= 0) and (axis < e_MaxJoyAxes) then
  begin
    key := e_JoyAxisToKey(joyId, axis, AX_PLUS);
    minuskey := e_JoyAxisToKey(joyId, axis, AX_MINUS);
    if val < -e_JoystickDeadzones[joyId] then
    begin
      if e_KeyPressed(key) then
      begin
        e_KeyUpDown(key, False);
        g_Console_ProcessBind(key, False);
      end;
      if not e_KeyPressed(minuskey) then
      begin
        e_KeyUpDown(minuskey, True);
        g_Console_ProcessBind(minuskey, True);
      end;
    end
    else if val > e_JoystickDeadzones[joyId] then
    begin
      if e_KeyPressed(minuskey) then
      begin
        e_KeyUpDown(minuskey, False);
        g_Console_ProcessBind(minuskey, False);
      end;
      if not e_KeyPressed(key) then
      begin
        e_KeyUpDown(key, True);
        g_Console_ProcessBind(key, True);
      end;
    end
    else
    begin
      if e_KeyPressed(minuskey) then
      begin
        e_KeyUpDown(minuskey, False);
        g_Console_ProcessBind(minuskey, False);
      end;
      if e_KeyPressed(key) then
      begin
        e_KeyUpDown(key, False);
        g_Console_ProcessBind(key, False);
      end;
    end;
  end;
end;

////////////////////////////////////////////////////////////////////////////////////////////////////

function sys_HandleEvents (): Boolean;
var
  evType, a, b, c, cmdLen: cint;
  cmdBuf: array [0..511] of AnsiChar;
  cmdStr: AnsiString;
const
  inCmd: Boolean = False;
begin
  Result := webQuitRequested;
  while web_sys_poll_event(@evType, @a, @b, @c) <> 0 do
  begin
    case evType of
      WEB_EV_KEYDOWN: HandleWebKey(a, True, b <> 0);
      WEB_EV_KEYUP:   HandleWebKey(a, False, False);
      WEB_EV_TEXT:    HandleWebText(a);
      WEB_EV_RESIZE:  UpdateSize(a, b);
      WEB_EV_BLUR:
        begin
          e_UnpressAllKeys();
          {$IFDEF ENABLE_SOUND}
          if gMuteWhenInactive then e_MuteChannels(True);
          {$ENDIF}
        end;
      WEB_EV_FOCUS:
        begin
          ResetTimer();
          {$IFDEF ENABLE_SOUND}
          e_MuteChannels(False);
          {$ENDIF}
        end;
      WEB_EV_QUIT:
        begin
          webQuitRequested := True;
          Result := True;
        end;
      WEB_EV_JOY_BUTTON: HandleWebJoyButton(a, b, c);
      WEB_EV_JOY_AXIS:   HandleWebJoyAxis(a, b, c);
      WEB_EV_JOY_DEVICE:
        if (a >= 0) and (a < e_MaxJoys) then
          e_JoystickAvailable[a] := (b <> 0);
      WEB_EV_VKEY: HandleWebVKey(a, b <> 0);
    end;
  end;

  if (not Result) and (not inCmd) and g_Net_IsNetworkAvailable() then
  begin
    cmdLen := web_sys_poll_cmd(@cmdBuf[0], SizeOf(cmdBuf) - 1);
    if (cmdLen > 0) and (cmdLen < SizeOf(cmdBuf)) then
    begin
      cmdBuf[cmdLen] := #0;
      SetString(cmdStr, PAnsiChar(@cmdBuf[0]), cmdLen);
      inCmd := True;
      try
        g_Console_Process(cmdStr, False);
      finally
        inCmd := False;
      end;
    end;
  end;
end;

procedure sys_RequestQuit ();
begin
  webQuitRequested := True;
end;

procedure sys_YieldTimeSlice ();
begin
  web_sys_yield(0);
end;

procedure sys_Delay (ms: Integer);
begin
  if ms < 0 then ms := 0;
  web_sys_yield(ms);
end;

function sys_GetTicks (): Int64;
begin
  Result := Trunc(web_sys_get_ticks());
end;

////////////////////////////////////////////////////////////////////////////////////////////////////

procedure sys_EnableVSync (yes: Boolean);
begin
  web_sys_set_vsync(Ord(yes));
end;

function sys_GetDisplayModes (bpp: Integer): SSArray;
const
  StdModes: array [0..6] of AnsiString = (
    '640x480', '800x600', '960x540', '1024x768', '1280x720', '1600x900', '1920x1080'
  );
var
  i: Integer;
begin
  SetLength(Result, Length(StdModes));
  for i := 0 to High(StdModes) do
    Result[i] := StdModes[i];
end;

function sys_SetDisplayMode (w, h, bpp: Integer; fullscreen, maximized, reset: Boolean): Boolean;
var
  cw, ch: cint;
  fbo: Boolean;
begin
  if (not webWindowInited) or reset then
  begin
    if not webWindowInited then
    begin
      cw := w;
      ch := h;
      web_sys_get_canvas_size(@cw, @ch);
      if (cw >= 320) and (ch >= 200) then
      begin
        w := cw;
        h := ch;
      end;

      {$IFDEF NOGL_INIT}
      nogl_Init();
      fbo := nogl_ExtensionSupported('GL_OES_framebuffer_object');
      if glRenderToFBO and not fbo then
        glRenderToFBO := False;
      {$ENDIF}
      gwin_has_stencil := True;
      webWindowInited := True;
    end;

    w := Max(320, w);
    h := Max(200, h);
    web_sys_set_mode(w, h, Ord(fullscreen));
    web_sys_set_title(PChar('Web ' + GAME_NAME));

    gFullScreen := fullscreen;
    gRC_FullScreen := fullscreen;
    gWinMaximized := maximized;
    gRC_Maximized := maximized;

    UpdateSize(w, h);
  end;
  Result := True;
end;

procedure sys_Repaint ();
begin
  {$IFDEF USE_WEBGL}
  glFlush();
  {$ENDIF}
  web_sys_yield(-1);
end;

////////////////////////////////////////////////////////////////////////////////////////////////////

procedure sys_Init ();
begin
  e_WriteLog('Init Web system driver', TMsgType.Notify);
  webQuitRequested := False;
  web_sys_init();
end;

procedure sys_Final ();
begin
  e_WriteLog('Releasing Web system driver', TMsgType.Notify);
  {$IFDEF NOGL_INIT}
  if webWindowInited then
    nogl_Quit();
  {$ENDIF}
  webWindowInited := False;
  webSizeApplied := False;
  web_sys_final();
end;
