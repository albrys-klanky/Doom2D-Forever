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

// WebAssembly / Browser keyboard scancodes.
// Uses exact USB HID / SDL2 numeric scancode IDs so default bindings and dfconfig.cfg remain 100% compatible.

const
  e_MaxKbdKeys = 512;

  IK_INVALID        = 0;

  IK_A              = 4;
  IK_B              = 5;
  IK_C              = 6;
  IK_D              = 7;
  IK_E              = 8;
  IK_F              = 9;
  IK_G              = 10;
  IK_H              = 11;
  IK_I              = 12;
  IK_J              = 13;
  IK_K              = 14;
  IK_L              = 15;
  IK_M              = 16;
  IK_N              = 17;
  IK_O              = 18;
  IK_P              = 19;
  IK_Q              = 20;
  IK_R              = 21;
  IK_S              = 22;
  IK_T              = 23;
  IK_U              = 24;
  IK_V              = 25;
  IK_W              = 26;
  IK_X              = 27;
  IK_Y              = 28;
  IK_Z              = 29;

  IK_1              = 30;
  IK_2              = 31;
  IK_3              = 32;
  IK_4              = 33;
  IK_5              = 34;
  IK_6              = 35;
  IK_7              = 36;
  IK_8              = 37;
  IK_9              = 38;
  IK_0              = 39;

  IK_RETURN         = 40;
  IK_ENTER          = 40;
  IK_ESCAPE         = 41;
  IK_BACKSPACE      = 42;
  IK_TAB            = 43;
  IK_SPACE          = 44;

  IK_MINUS          = 45;
  IK_EQUALS         = 46;
  IK_LBRACKET       = 47;
  IK_RBRACKET       = 48;
  IK_BACKSLASH      = 49;
  IK_SEMICOLON      = 51;
  IK_QUOTE          = 52;
  IK_BACKQUOTE      = 53;
  IK_GRAVE          = 53;
  IK_COMMA          = 54;
  IK_DOT            = 55;
  IK_SLASH          = 56;
  IK_CAPSLOCK       = 57;

  IK_F1             = 58;
  IK_F2             = 59;
  IK_F3             = 60;
  IK_F4             = 61;
  IK_F5             = 62;
  IK_F6             = 63;
  IK_F7             = 64;
  IK_F8             = 65;
  IK_F9             = 66;
  IK_F10            = 67;
  IK_F11            = 68;
  IK_F12            = 69;

  IK_PRINTSCR       = 70;
  IK_SCROLLLOCK     = 71;
  IK_PAUSE          = 72;
  IK_INSERT         = 73;
  IK_HOME           = 74;
  IK_PAGEUP         = 75;
  IK_DELETE         = 76;
  IK_END            = 77;
  IK_PAGEDN         = 78;
  IK_RIGHT          = 79;
  IK_LEFT           = 80;
  IK_DOWN           = 81;
  IK_UP             = 82;

  IK_NUMLOCK        = 83;
  IK_KPDIVIDE       = 84;
  IK_KPMULTIPLE     = 85;
  IK_KPMINUS        = 86;
  IK_KPPLUS         = 87;
  IK_KPENTER        = 88;
  IK_KPRETURN       = 88;
  IK_KPEND          = 89;
  IK_KPDOWN         = 90;
  IK_KPPAGEDN       = 91;
  IK_KPLEFT         = 92;
  IK_KP5            = 93;
  IK_KPRIGHT        = 94;
  IK_KPHOME         = 95;
  IK_KPUP           = 96;
  IK_KPPAGEUP       = 97;
  IK_KPINSERT       = 98;
  IK_KPDOT          = 99;

  IK_NONUSBACKSLASH = 100;
  IK_MENU           = 118;
  IK_SELECT         = 119;

  IK_CTRL           = 224;
  IK_CONTROL        = 224;
  IK_SHIFT          = 225;
  IK_ALT            = 226;
  IK_WIN            = 227;
  IK_RCTRL          = 228;
  IK_RSHIFT         = 229;
  IK_RALT           = 230;
  IK_RWIN           = 231;

  IK_LASTKEY        = e_MaxKbdKeys - 1;
