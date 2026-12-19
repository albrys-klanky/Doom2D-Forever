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

uses ctypes, g_console;

procedure web_sys_show_keyboard(yes: cint); cdecl; external 'd2df_web' name 'sys_show_keyboard';

procedure g_Touch_Init ();
begin
  g_touch_enabled := False;
  g_touch_devices_detected := False;
end;

procedure g_Touch_ShowKeyboard (yes: Boolean);
begin
  web_sys_show_keyboard(Ord(yes));
end;

procedure g_Touch_Draw ();
begin
end;
