{$INCLUDE a_modes.inc}
program test_core_equivalence;

{ Comprehensive deterministic Native x86_64 vs WASM32 core engine equivalence test.
  Outputs canonical text lines that MUST match byte-for-byte between Native Linux
  and wasm32-wasip1, and optionally writes/verifies a cross-architecture binary
  save-format payload (--write-bin <path> / --verify-bin <path>) plus inspects
  official DF-Assets WAD/PK3 archives (--assets-dir <dir>). }

uses
  SysUtils, Classes, Math, md5,
  {$IFDEF CPUWASM32}
  ctypes, wasm_libc,
  {$ENDIF}
  binheap, hashtable, idpool, geom, utils, xstreams, sfs, sfsZipFS, wadreader, e_msg;

var
  gRngState: LongWord = $12345678;

function nextRand (): LongWord;
begin
  gRngState := LongWord(gRngState * 1664525 + 1013904223);
  result := gRngState;
end;

function bytesToHex (const data: Pointer; len: Integer): AnsiString;
const
  HEX: array [0..15] of AnsiChar = '0123456789abcdef';
var
  p: PByte;
  i: Integer;
begin
  SetLength(result, len * 2);
  p := PByte(data);
  for i := 0 to len - 1 do
  begin
    result[i * 2 + 1] := HEX[p[i] shr 4];
    result[i * 2 + 2] := HEX[p[i] and $0F];
  end;
end;

procedure testContainers ();
var
  heap: TBinaryHeapIntLess;
  hash: THashIntInt;
  pool: TIdPool;
  ids: array [0..255] of LongWord;
  i, k, v, outv, cnt: Integer;
  acc: Int64;
begin
  // 1. TBinaryHeapInt deterministic stress
  heap := TBinaryHeapIntLess.Create();
  try
    for i := 1 to 200 do
      heap.insert(LongInt(nextRand() mod 100000) - 50000);
    acc := 0;
    cnt := 0;
    while heap.count > 0 do
    begin
      Inc(cnt);
      acc := acc * 31 + heap.front;
      heap.popFront();
    end;
    writeln('HEAP_MIN count=' + IntToStr(cnt) + ' acc=' + IntToStr(acc));
  finally
    heap.Free();
  end;

  // 2. THashIntInt deterministic insert/update/delete/rehash
  hash := THashIntInt.Create();
  try
    for i := 0 to 1023 do
    begin
      k := LongInt(nextRand() mod 512) - 256;
      v := LongInt(nextRand() and $7FFFFFFF);
      hash.put(k, v);
      if (i mod 3 = 0) then
        hash.del(LongInt(nextRand() mod 512) - 256);
    end;
    acc := 0;
    cnt := 0;
    for k := -256 to 255 do
    begin
      if hash.get(k, outv) then
      begin
        Inc(cnt);
        acc := (acc xor (Int64(k) * 131 + outv)) + cnt;
      end;
    end;
    writeln('HASH_INT count=' + IntToStr(cnt) + ' hashCount=' + IntToStr(hash.count) + ' acc=' + IntToStr(acc));
  finally
    hash.Free();
  end;

  // 3. TIdPool deterministic alloc/release/reuse
  pool := TIdPool.Create();
  try
    for i := 0 to High(ids) do
      ids[i] := pool.alloc();
    for i := 0 to High(ids) do
      if (i mod 2 = 0) then
        pool.release(ids[i]);
    acc := 0;
    for i := 0 to 127 do
      acc := acc * 17 + Int64(pool.alloc());
    writeln('IDPOOL used=' + IntToStr(pool.usedIds) + ' free=' + IntToStr(pool.freeIds) + ' acc=' + IntToStr(acc));
  finally
    pool.Free();
  end;
end;

procedure testNetMsgProtocol ();
var
  msg, nested: TMsg;
  digestIn, digestOut: TMD5Digest;
  overrunCaught: Boolean;
  i: Integer;
  sVal: AnsiString;
begin
  msg.Alloc(32);
  nested.Alloc(16);
  try
    for i := 0 to 15 do digestIn[i] := Byte(i * 17 + 3);
    nested.Write(Byte(200));
    nested.Write(Word(65535));
    nested.Write(LongInt(-123456789));

    msg.Write(Byte(100));                   // NET_MSG_INFO
    msg.Write(ShortInt(-128));
    msg.Write(Word(57133));                 // NET_PING_PORT
    msg.Write(SmallInt(-32768));
    msg.Write(LongWord($DEADBEEF));
    msg.Write(LongInt(-2147483647));
    msg.Write(Int64(-9000000000000000123));
    sVal := 'Doom2DF_NetProto_188_' + Chr($CF) + Chr($F0) + Chr($E8) + Chr($E2) + Chr($E5) + Chr($F2);
    msg.Write(sVal);
    msg.Write(digestIn);
    msg.Write(nested);

    writeln('NETMSG_WIRE len=' + IntToStr(msg.CurSize) + ' hex=' + bytesToHex(msg.Data, msg.CurSize));
    writeln('NETMSG_MD5 ' + MD5Print(MD5Buffer(msg.Data^, msg.CurSize)));

    msg.BeginReading();
    if msg.ReadByte() <> 100 then raise Exception.Create('Byte mismatch');
    if msg.ReadShortInt() <> -128 then raise Exception.Create('ShortInt mismatch');
    if msg.ReadWord() <> 57133 then raise Exception.Create('Word mismatch');
    if msg.ReadSmallInt() <> -32768 then raise Exception.Create('SmallInt mismatch');
    if msg.ReadLongWord() <> $DEADBEEF then raise Exception.Create('LongWord mismatch');
    if msg.ReadLongInt() <> -2147483647 then raise Exception.Create('LongInt mismatch');
    if msg.ReadInt64() <> -9000000000000000123 then raise Exception.Create('Int64 mismatch');
    if msg.ReadString() <> sVal then raise Exception.Create('String mismatch');
    digestOut := msg.ReadMD5();
    if not CompareMem(@digestIn, @digestOut, 16) then raise Exception.Create('MD5 mismatch');
    if msg.ReadByte() <> 200 then raise Exception.Create('Nested Byte mismatch');
    if msg.ReadWord() <> 65535 then raise Exception.Create('Nested Word mismatch');
    if msg.ReadLongInt() <> -123456789 then raise Exception.Create('Nested LongInt mismatch');
    writeln('NETMSG_READ_LEFT ' + IntToStr(msg.BytesLeft()));

    overrunCaught := False;
    try
      msg.ReadByte();
    except
      on E: Exception do overrunCaught := True;
    end;
    writeln('NETMSG_OVERRUN_CAUGHT ' + BoolToStr(overrunCaught, 'true', 'false'));
  finally
    nested.Free();
    msg.Free();
  end;
end;

procedure testGeomAndUtils ();
var
  x0, y0, x1, y1: Single;
  inx, iny: Integer;
  clipped, hit: Boolean;
  utfSrc, winStr, utfBack, formatted: AnsiString;
begin
  x0 := -20.5; y0 := -10.25; x1 := 120.75; y1 := 90.5;
  clipped := clipLine(x0, y0, x1, y1, 0.0, 0.0, 100.0, 50.0);
  writeln('GEOM_CLIP ' + BoolToStr(clipped, '1', '0') + ' ' +
          IntToStr(Round(x0 * 100)) + ' ' + IntToStr(Round(y0 * 100)) + ' ' +
          IntToStr(Round(x1 * 100)) + ' ' + IntToStr(Round(y1 * 100)));

  hit := lineAABBIntersects(-10, 5, 100, 35, 20, 10, 30, 20, inx, iny);
  writeln('GEOM_AABB1 ' + BoolToStr(hit, '1', '0') + ' ' + IntToStr(inx) + ' ' + IntToStr(iny));
  hit := lineAABBIntersects(0, 0, 10, 0, 20, 10, 30, 20, inx, iny);
  writeln('GEOM_AABB2 ' + BoolToStr(hit, '1', '0'));

  // Russian UTF-8 <-> CP1251 roundtrip ("Привет, Дум2Д!")
  utfSrc := #$D0#$9F#$D1#$80#$D0#$B8#$D0#$B2#$D0#$B5#$D1#$82 + ', ' + #$D0#$94#$D1#$83#$D0#$BC + '2' + #$D0#$94 + '!';
  winStr := utf2win(utfSrc);
  utfBack := win2utf(winStr);
  writeln('CP1251_HEX ' + bytesToHex(Pointer(winStr), Length(winStr)) + ' roundtrip=' + BoolToStr(utfBack = utfSrc, 'ok', 'fail'));

  // formatstrf exercises wasm_compat.c d2df_snprintf_* on WASM32 vs libc snprintf on Native
  formatted := formatstrf('i=%d u=%u x=%x s=%s f=%.3f', [-42, LongWord($B2D05E00), $CAFE, 'D2DF', Double(3.14159)]);
  writeln('FORMATSTRF ' + formatted);

  writeln('NLERP_CLAMP ' + IntToStr(nlerp(10, 110, 0.25)) + ' ' + IntToStr(nclamp(LongInt(500), -100, 100)));
  writeln('WAD_EXTRACT ' + g_ExtractWadName('C:\games\standart.pk3:\MAPS\MAP01'));
end;

procedure writeBinarySaveSample (st: TStream);
begin
  // Mirrors g_saveload.pas binary serialization layout (DFSV / PLVW / _OBJ)
  utils.writeSign(st, 'DFSV');
  st.WriteByte(7);
  utils.streamWriteStr(st, 'Equivalence Save Test');
  utils.writeSign(st, 'PLVW');
  st.WriteInt32LE(1024);
  st.WriteInt32LE(LongInt(-768));
  st.WriteDWordLE($ABCDEF01);
  st.WriteInt64LE(Int64(-123456789012345));
  utils.writeSign(st, '_OBJ');
  st.WriteByte(0);
  st.WriteInt32LE(320);
  st.WriteInt32LE(240);
  st.WriteInt16LE(SmallInt(-16));
  st.WriteWordLE(64);
  utils.streamWriteStr(st, 'END');
end;

procedure verifyBinarySaveSample (st: TStream; const labelStr: AnsiString);
var
  ver, objVer: Byte;
  title, endMark: AnsiString;
  i1, i2, ox, oy: LongInt;
  u1: LongWord;
  q1: Int64;
  s1: SmallInt;
  w1: Word;
begin
  if not utils.checkSign(st, 'DFSV') then raise Exception.Create(labelStr + ': bad DFSV sign');
  ver := st.ReadByte();
  title := utils.streamReadStr(st);
  if not utils.checkSign(st, 'PLVW') then raise Exception.Create(labelStr + ': bad PLVW sign');
  i1 := st.ReadInt32LE();
  i2 := st.ReadInt32LE();
  u1 := st.ReadDWordLE();
  q1 := st.ReadInt64LE();
  if not utils.checkSign(st, '_OBJ') then raise Exception.Create(labelStr + ': bad _OBJ sign');
  objVer := st.ReadByte();
  ox := st.ReadInt32LE();
  oy := st.ReadInt32LE();
  s1 := st.ReadInt16LE();
  w1 := st.ReadWordLE();
  endMark := utils.streamReadStr(st);
  writeln(labelStr + ' ver=' + IntToStr(ver) + ' title=' + title +
          ' vals=' + IntToStr(i1) + ',' + IntToStr(i2) + ',' + IntToStr(u1) + ',' + IntToStr(q1) +
          ' obj=' + IntToStr(objVer) + ',' + IntToStr(ox) + ',' + IntToStr(oy) + ',' + IntToStr(s1) + ',' + IntToStr(w1) +
          ' end=' + endMark);
end;

procedure testSaveBinary (const writePath, verifyPath: AnsiString);
var
  ms: TMemoryStream;
  fs: TFileStream;
begin
  ms := TMemoryStream.Create();
  try
    writeBinarySaveSample(ms);
    writeln('SAVESAMPLE_LEN ' + IntToStr(ms.Size) + ' md5=' + MD5Print(MD5Buffer(ms.Memory^, ms.Size)));
    ms.Position := 0;
    verifyBinarySaveSample(ms, 'SAVESAMPLE_MEM');
    if writePath <> '' then
    begin
      fs := TFileStream.Create(writePath, fmCreate);
      try
        ms.Position := 0;
        fs.CopyFrom(ms, ms.Size);
      finally
        fs.Free();
      end;
    end;
  finally
    ms.Free();
  end;

  if verifyPath <> '' then
  begin
    fs := TFileStream.Create(verifyPath, fmOpenRead or fmShareDenyNone);
    try
      verifyBinarySaveSample(fs, 'SAVESAMPLE_CROSS');
    finally
      fs.Free();
    end;
  end;
end;

procedure testOfficialAssets (const assetsDir: AnsiString);
  procedure inspectWad (const relPath, sampleLump: AnsiString);
  var
    wad: TWADFile;
    maps: SSArray;
    pData: Pointer;
    len, i: Integer;
    mapList: AnsiString;
  begin
    wad := TWADFile.Create();
    try
      if not wad.ReadFile(assetsDir + '/' + relPath) then
        raise Exception.Create('Failed to read WAD: ' + relPath);
      maps := wad.GetMapResources();
      mapList := '';
      for i := 0 to High(maps) do
      begin
        if i > 0 then mapList := mapList + ',';
        mapList := mapList + maps[i];
      end;
      writeln('WAD_MAPS ' + relPath + ' count=' + IntToStr(Length(maps)) + ' list=' + mapList);

      if sampleLump <> '' then
      begin
        pData := nil;
        len := 0;
        if not (wad.GetResource(sampleLump, pData, len) or wad.GetMapResource(sampleLump, pData, len)) then
          raise Exception.Create('Missing lump ' + sampleLump + ' in ' + relPath);
        try
          writeln('WAD_LUMP ' + relPath + ':' + sampleLump + ' len=' + IntToStr(len) + ' md5=' + MD5Print(MD5Buffer(pData^, len)));
        finally
          FreeMem(pData);
        end;
      end;
    finally
      wad.Free();
    end;
  end;
begin
  inspectWad('wads/standart.pk3', 'STDTEXTURES/WALL128');
  inspectWad('maps/megawads/doom2d.pk3', 'MAP01');
  inspectWad('data/game.pk3', 'FONTS/STDFONT');
end;

{$IFDEF CPUWASM32}
procedure testWasmLibcHeap ();
var
  ptrs: array [0..255] of PByte;
  p, p2: PByte;
  i, j: Integer;
begin
  if wasm_malloc(High(csize_t)) <> nil then raise Exception.Create('malloc overflow did not return nil');
  if wasm_calloc(High(csize_t), 2) <> nil then raise Exception.Create('calloc overflow did not return nil');

  p := PByte(wasm_calloc(64, 4));
  if p = nil then raise Exception.Create('calloc failed');
  if (PtrUInt(p) and 15) <> 0 then raise Exception.Create('calloc not 16-byte aligned');
  for i := 0 to 255 do
    if p[i] <> 0 then raise Exception.Create('calloc not zeroed');
  for i := 0 to 255 do p[i] := Byte(i);

  p2 := PByte(wasm_realloc(p, 1024));
  if p2 = nil then raise Exception.Create('realloc grow failed');
  for i := 0 to 255 do
    if p2[i] <> Byte(i) then raise Exception.Create('realloc grow corrupted data');
  p := PByte(wasm_realloc(p2, 128));
  if p = nil then raise Exception.Create('realloc shrink failed');
  for i := 0 to 127 do
    if p[i] <> Byte(i) then raise Exception.Create('realloc shrink corrupted data');
  wasm_free(p);

  for i := 0 to High(ptrs) do
  begin
    ptrs[i] := PByte(wasm_malloc(csize_t((i + 1) * 17)));
    if ptrs[i] = nil then raise Exception.Create('churn malloc failed');
    for j := 0 to (i + 1) * 17 - 1 do
      ptrs[i][j] := Byte((i + j) and $FF);
  end;
  for i := High(ptrs) downto 0 do
  begin
    for j := 0 to (i + 1) * 17 - 1 do
      if ptrs[i][j] <> Byte((i + j) and $FF) then raise Exception.Create('churn verify failed');
    wasm_free(ptrs[i]);
  end;
end;
{$ENDIF}

var
  idx: Integer;
  assetsDir, writeBin, verifyBin: AnsiString;
begin
  assetsDir := '';
  writeBin := '';
  verifyBin := '';
  idx := 1;
  while idx <= ParamCount do
  begin
    if (ParamStr(idx) = '--assets-dir') and (idx < ParamCount) then
    begin
      Inc(idx);
      assetsDir := ParamStr(idx);
    end
    else if (ParamStr(idx) = '--write-bin') and (idx < ParamCount) then
    begin
      Inc(idx);
      writeBin := ParamStr(idx);
    end
    else if (ParamStr(idx) = '--verify-bin') and (idx < ParamCount) then
    begin
      Inc(idx);
      verifyBin := ParamStr(idx);
    end;
    Inc(idx);
  end;

  testContainers();
  testNetMsgProtocol();
  testGeomAndUtils();
  testSaveBinary(writeBin, verifyBin);
  if assetsDir <> '' then
    testOfficialAssets(assetsDir);
  {$IFDEF CPUWASM32}
  testWasmLibcHeap();
  {$ENDIF}
  writeln('CORE_EQUIVALENCE_OK');
end.
