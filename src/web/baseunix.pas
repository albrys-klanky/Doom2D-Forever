{$MODE OBJFPC}
unit BaseUnix;

{ Minimal WASI/wasm32 compatibility shim providing TFDSet and fpFD_* helpers
  used by the unmodified ENet-Pascal submodule. Included exclusively in the
  WebAssembly unit search path (-Fusrc/web). }

interface

{$IFDEF CPUWASM32}
uses
  ctypes;

const
  FD_SETSIZE = 1024;
  FD_BITS_PER_WORD = 32;
  FD_WORDS = FD_SETSIZE div FD_BITS_PER_WORD;

type
  TFDSet = record
    fds_bits: array[0..FD_WORDS - 1] of cuint32;
  end;
  PFDSet = ^TFDSet;

procedure fpFD_ZERO(var nset: TFDSet);
procedure fpFD_SET(fdno: cint; var nset: TFDSet);
procedure fpFD_CLR(fdno: cint; var nset: TFDSet);
function fpFD_ISSET(fdno: cint; const nset: TFDSet): cint;
{$ENDIF}

implementation

{$IFDEF CPUWASM32}
procedure fpFD_ZERO(var nset: TFDSet);
begin
  FillChar(nset, SizeOf(nset), 0);
end;

procedure fpFD_SET(fdno: cint; var nset: TFDSet);
begin
  if (fdno >= 0) and (fdno < FD_SETSIZE) then
    nset.fds_bits[fdno div FD_BITS_PER_WORD] :=
      nset.fds_bits[fdno div FD_BITS_PER_WORD] or (cuint32(1) shl (fdno mod FD_BITS_PER_WORD));
end;

procedure fpFD_CLR(fdno: cint; var nset: TFDSet);
begin
  if (fdno >= 0) and (fdno < FD_SETSIZE) then
    nset.fds_bits[fdno div FD_BITS_PER_WORD] :=
      nset.fds_bits[fdno div FD_BITS_PER_WORD] and not (cuint32(1) shl (fdno mod FD_BITS_PER_WORD));
end;

function fpFD_ISSET(fdno: cint; const nset: TFDSet): cint;
begin
  if (fdno >= 0) and (fdno < FD_SETSIZE) then
  begin
    if (nset.fds_bits[fdno div FD_BITS_PER_WORD] and (cuint32(1) shl (fdno mod FD_BITS_PER_WORD))) <> 0 then
      Exit(1);
  end;
  Result := 0;
end;
{$ENDIF}

end.
