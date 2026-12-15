{$MODE OBJFPC}
unit Sockets;

{ Minimal WASI/wasm32 compatibility shim providing network byte-order helpers
  used by the unmodified ENet-Pascal submodule. Included exclusively in the
  WebAssembly unit search path (-Fusrc/web). }

interface

{$IFDEF CPUWASM32}
function htons(host: Word): Word; inline;
function ntohs(net: Word): Word; inline;
function htonl(host: LongWord): LongWord; inline;
function ntohl(net: LongWord): LongWord; inline;
{$ENDIF}

implementation

{$IFDEF CPUWASM32}
function htons(host: Word): Word; inline;
begin
  Result := SwapEndian(host);
end;

function ntohs(net: Word): Word; inline;
begin
  Result := SwapEndian(net);
end;

function htonl(host: LongWord): LongWord; inline;
begin
  Result := SwapEndian(host);
end;

function ntohl(net: LongWord): LongWord; inline;
begin
  Result := SwapEndian(net);
end;
{$ENDIF}

end.
