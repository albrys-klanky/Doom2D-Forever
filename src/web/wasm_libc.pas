{$MODE OBJFPC}
{$LONGSTRINGS ON}
unit wasm_libc;

{ Bridges C heap functions (malloc/calloc/realloc/free) onto the FPC memory
  manager on wasm32-wasip1 so C static libraries compiled with wasi-sdk share
  FPC linear memory without colliding with wasi-libc's dlmalloc. }

interface

{$IFDEF CPUWASM32}
uses
  ctypes;

function wasm_malloc(size: csize_t): Pointer; cdecl;
function wasm_calloc(nmemb, size: csize_t): Pointer; cdecl;
function wasm_realloc(ptr: Pointer; size: csize_t): Pointer; cdecl;
procedure wasm_free(ptr: Pointer); cdecl;
{$ENDIF}

implementation

{$IFDEF CPUWASM32}
const
  ALLOC_ALIGN = 16;

function safe_getmem(allocSize: PtrUInt): PByte; inline;
begin
  Result := nil;
  try
    Result := GetMem(allocSize);
  except
    Result := nil;
  end;
end;

function wasm_malloc(size: csize_t): Pointer; cdecl; [public, alias: 'malloc'];
var
  raw: PByte;
  allocSize: PtrUInt;
begin
  if size = 0 then
    size := 1;
  if PtrUInt(size) > High(PtrUInt) - ALLOC_ALIGN then
    Exit(nil);
  allocSize := PtrUInt(size) + ALLOC_ALIGN;
  raw := safe_getmem(allocSize);
  if raw = nil then
    Exit(nil);
  PPtrUInt(raw)^ := PtrUInt(size);
  Result := raw + ALLOC_ALIGN;
end;

function wasm_calloc(nmemb, size: csize_t): Pointer; cdecl; [public, alias: 'calloc'];
var
  total: PtrUInt;
begin
  if (nmemb = 0) or (size = 0) then
    total := 1
  else
  begin
    if PtrUInt(nmemb) > (High(PtrUInt) div PtrUInt(size)) then
      Exit(nil);
    total := PtrUInt(nmemb) * PtrUInt(size);
  end;
  Result := wasm_malloc(total);
  if Result <> nil then
    FillChar(Result^, total, 0);
end;

function wasm_realloc(ptr: Pointer; size: csize_t): Pointer; cdecl; [public, alias: 'realloc'];
var
  oldRaw, newRaw: PByte;
  oldSize, copySize: PtrUInt;
begin
  if ptr = nil then
    Exit(wasm_malloc(size));
  if size = 0 then
  begin
    wasm_free(ptr);
    Exit(nil);
  end;
  if PtrUInt(size) > High(PtrUInt) - ALLOC_ALIGN then
    Exit(nil);
  oldRaw := PByte(ptr) - ALLOC_ALIGN;
  oldSize := PPtrUInt(oldRaw)^;
  newRaw := safe_getmem(PtrUInt(size) + ALLOC_ALIGN);
  if newRaw = nil then
    Exit(nil);
  PPtrUInt(newRaw)^ := PtrUInt(size);
  if oldSize < PtrUInt(size) then
    copySize := oldSize
  else
    copySize := PtrUInt(size);
  if copySize > 0 then
    Move(ptr^, (newRaw + ALLOC_ALIGN)^, copySize);
  FreeMem(oldRaw);
  Result := newRaw + ALLOC_ALIGN;
end;

procedure wasm_free(ptr: Pointer); cdecl; [public, alias: 'free'];
var
  raw: PByte;
begin
  if ptr = nil then
    Exit;
  raw := PByte(ptr) - ALLOC_ALIGN;
  FreeMem(raw);
end;

initialization
  { C callers (e.g. libenet) expect malloc/realloc to return NULL on OOM rather than raising }
  ReturnNilIfGrowHeapFails := True;
{$ENDIF}

end.
