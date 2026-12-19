{$MODE OBJFPC}
{$LONGSTRINGS ON}
program poc_wasm;

uses
  SysUtils, Classes, ctypes, wasm_libc;

{$LINKLIB poc_clib}
{$LINKLIB c}

function poc_c_sum_and_alloc(values: Pcint32; count: cint32): cint32; cdecl; external name 'poc_c_sum_and_alloc';
function poc_c_strlen(s: PAnsiChar): cint32; cdecl; external name 'poc_c_strlen';

type
  EPocCustomError = class(Exception);

procedure TriggerNestedException;
begin
  raise EPocCustomError.Create('PoC exception message');
end;

var
  vals: array[0..3] of cint32 = (10, 20, 30, 40);
  sumRes, lenRes: cint32;
  caught, finallyRan: Boolean;
  ms: TMemoryStream;
  msg: AnsiString;
begin
  WriteLn('[PoC] Starting wasm32-wasip1 verification...');

  { 1. Verify Pascal try..except + try..finally under -CTbfexceptions }
  caught := False;
  finallyRan := False;
  try
    try
      TriggerNestedException;
    finally
      finallyRan := True;
    end;
  except
    on E: EPocCustomError do
    begin
      caught := (E.Message = 'PoC exception message');
      WriteLn('[PoC] Caught exception: ', E.ClassName, ': ', E.Message);
    end;
  end;

  if (not caught) or (not finallyRan) then
  begin
    WriteLn('[PoC] FAIL: exception handling mismatch');
    Halt(1);
  end;

  { 2. Verify C static library linking + shared FPC/C allocator }
  sumRes := poc_c_sum_and_alloc(@vals[0], 4);
  lenRes := poc_c_strlen('Doom2D-Forever-WASM');
  WriteLn('[PoC] C sum_and_alloc = ', sumRes, ' (expected 142)');
  WriteLn('[PoC] C strlen = ', lenRes, ' (expected 19)');

  if (sumRes <> 142) or (lenRes <> 19) then
  begin
    WriteLn('[PoC] FAIL: C interop mismatch');
    Halt(2);
  end;

  { 3. Verify Classes TMemoryStream }
  ms := TMemoryStream.Create;
  try
    msg := 'WASI-OK';
    ms.WriteBuffer(msg[1], Length(msg));
    if ms.Size <> 7 then
    begin
      WriteLn('[PoC] FAIL: TMemoryStream size mismatch');
      Halt(3);
    end;
    WriteLn('[PoC] TMemoryStream size = ', ms.Size);
  finally
    ms.Free;
  end;

  WriteLn('[PoC] ALL CHECKS PASSED');
end.
