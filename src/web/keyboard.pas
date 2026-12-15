{$MODE OBJFPC}
unit Keyboard;

{ Minimal WASI/wasm32 compatibility shim for FPC rtl-console Keyboard unit
  used by g_console.pas (terminal polling in headless server mode).
  Included exclusively in the WebAssembly unit search path (-Fusrc/web). }

interface

{$IFDEF CPUWASM32}
type
  TKeyEvent = LongInt;

procedure InitKeyboard;
procedure DoneKeyboard;
function PollKeyEvent: TKeyEvent;
function GetKeyEvent: TKeyEvent;
function TranslateKeyEvent(KeyEvent: TKeyEvent): TKeyEvent;
function GetKeyEventChar(KeyEvent: TKeyEvent): Char;
{$ENDIF}

implementation

{$IFDEF CPUWASM32}
procedure InitKeyboard;
begin
end;

procedure DoneKeyboard;
begin
end;

function PollKeyEvent: TKeyEvent;
begin
  Result := 0;
end;

function GetKeyEvent: TKeyEvent;
begin
  Result := 0;
end;

function TranslateKeyEvent(KeyEvent: TKeyEvent): TKeyEvent;
begin
  Result := KeyEvent;
end;

function GetKeyEventChar(KeyEvent: TKeyEvent): Char;
begin
  Result := #0;
end;
{$ENDIF}

end.
