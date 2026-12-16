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

interface

uses
  {$IFDEF USE_MEMPOOL}mempool,{$ENDIF}
  SysUtils;

type
  TSoundID = PtrInt;

  TSoundRec = record
    Active: Boolean;
    isMusic: Boolean;
    Loops: Boolean;
    nRefs: Integer;
  end;

  TBasicSound = class{$IFDEF USE_MEMPOOL}(TPoolObject){$ENDIF}
  private
    FChan: Integer;
    FOldGain: Single;
    FMuted: Boolean;
    function InvalidChan(): Boolean; inline;
  protected
    FID: TSoundID;
    FMusic: Boolean;
    FPosition: DWORD;
    function RawPlay(Pan: Single; Volume: Single; aPos: DWORD): Boolean;
  public
    constructor Create();
    destructor Destroy(); override;
    procedure SetID(ID: TSoundID);
    procedure FreeSound();
    function IsPlaying(): Boolean;
    procedure Stop();
    function IsPaused(): Boolean;
    procedure Pause(Enable: Boolean);
    function GetVolume(): Single;
    procedure SetVolume(Volume: Single);
    function GetPan(): Single;
    procedure SetPan(Pan: Single);
    function IsMuted(): Boolean;
    procedure Mute(Enable: Boolean);
    function GetPosition(): DWORD;
    procedure SetPosition(aPos: DWORD);
    procedure SetPriority(priority: Cardinal);
  end;

const
  NO_SOUND_ID = TSoundID(-1);

function e_InitSoundSystem(NoOutput: Boolean = False): Boolean;

function e_LoadSound(FileName: String; var ID: TSoundID; isMusic: Boolean;
  ForceNoLoop: Boolean = False): Boolean;
function e_LoadSoundMem(pData: Pointer; Length: Integer; var ID: TSoundID; isMusic: Boolean;
  ForceNoLoop: Boolean = False): Boolean;

function e_PlaySound(ID: TSoundID): Integer;
function e_PlaySoundPan(ID: TSoundID; Pan: Single): Integer;
function e_PlaySoundVolume(ID: TSoundID; Volume: Single): Integer;
function e_PlaySoundPanVolume(ID: TSoundID; Pan, Volume: Single): Integer;

procedure e_ModifyChannelsVolumes(SoundMod: Single; setMode: Boolean);
procedure e_MuteChannels(Enable: Boolean);
procedure e_StopChannels();

procedure e_DeleteSound(ID: TSoundID);
procedure e_RemoveAllSounds();
procedure e_ReleaseSoundSystem();
procedure e_SoundUpdate();

var
  e_SoundsArray: array of TSoundRec;

implementation

uses
  Classes, ctypes, e_log, g_options, utils;

function  web_snd_init(noOutput: cint): cint; cdecl; external 'd2df_web' name 'snd_init';
procedure web_snd_release(); cdecl; external 'd2df_web' name 'snd_release';
function  web_snd_load_mem(id: cint; ptr: Pointer; len, isMusic, loop: cint): cint; cdecl; external 'd2df_web' name 'snd_load_mem';
procedure web_snd_delete(id: cint); cdecl; external 'd2df_web' name 'snd_delete';
function  web_snd_play(id: cint; pan, vol: cfloat; startPosMs: cuint): cint; cdecl; external 'd2df_web' name 'snd_play';
procedure web_snd_stop(chan: cint); cdecl; external 'd2df_web' name 'snd_stop';
procedure web_snd_pause(chan, enable: cint); cdecl; external 'd2df_web' name 'snd_pause';
function  web_snd_is_playing(chan: cint): cint; cdecl; external 'd2df_web' name 'snd_is_playing';
function  web_snd_is_paused(chan: cint): cint; cdecl; external 'd2df_web' name 'snd_is_paused';
procedure web_snd_set_volume(chan: cint; vol: cfloat); cdecl; external 'd2df_web' name 'snd_set_volume';
function  web_snd_get_volume(chan: cint): cfloat; cdecl; external 'd2df_web' name 'snd_get_volume';
procedure web_snd_set_pan(chan: cint; pan: cfloat); cdecl; external 'd2df_web' name 'snd_set_pan';
function  web_snd_get_pan(chan: cint): cfloat; cdecl; external 'd2df_web' name 'snd_get_pan';
function  web_snd_get_pos(chan: cint): cuint; cdecl; external 'd2df_web' name 'snd_get_pos';
procedure web_snd_set_pos(chan: cint; posMs: cuint); cdecl; external 'd2df_web' name 'snd_set_pos';
procedure web_snd_modify_volumes(soundMod: cfloat; setMode: cint); cdecl; external 'd2df_web' name 'snd_modify_volumes';
procedure web_snd_mute_all(enable: cint); cdecl; external 'd2df_web' name 'snd_mute_all';
procedure web_snd_stop_all(); cdecl; external 'd2df_web' name 'snd_stop_all';
procedure web_snd_update(); cdecl; external 'd2df_web' name 'snd_update';

const
  MAX_TRACKED_CHANS = 256;

type
  TChanTrack = record
    Handle: Integer;
    SoundID: TSoundID;
    Owner: TBasicSound;
  end;

var
  SoundInited: Boolean = False;
  SoundMuted: Boolean = False;
  TrackedChans: array [0..MAX_TRACKED_CHANS - 1] of TChanTrack;

function FindFreeSoundSlot(): TSoundID;
var
  i, oldLen: Integer;
begin
  for i := 0 to High(e_SoundsArray) do
    if not e_SoundsArray[i].Active then
      Exit(i);

  oldLen := Length(e_SoundsArray);
  SetLength(e_SoundsArray, oldLen + 32);
  for i := oldLen to High(e_SoundsArray) do
  begin
    e_SoundsArray[i].Active := False;
    e_SoundsArray[i].nRefs := 0;
  end;
  Result := oldLen;
end;

procedure ClearTrackSlot(idx: Integer);
var
  sid: TSoundID;
begin
  if (idx < 0) or (idx >= MAX_TRACKED_CHANS) then Exit;
  if TrackedChans[idx].Handle > 0 then
  begin
    sid := TrackedChans[idx].SoundID;
    if (sid >= 0) and (sid <= High(e_SoundsArray)) and (e_SoundsArray[sid].nRefs > 0) then
      Dec(e_SoundsArray[sid].nRefs);
    TrackedChans[idx].Handle := 0;
    TrackedChans[idx].SoundID := NO_SOUND_ID;
    TrackedChans[idx].Owner := nil;
  end;
end;

function RegisterChannel(handle: Integer; id: TSoundID; owner: TBasicSound): Integer;
var
  i: Integer;
begin
  Result := -1;
  if handle <= 0 then Exit;
  for i := 0 to MAX_TRACKED_CHANS - 1 do
  begin
    if TrackedChans[i].Handle = 0 then
    begin
      TrackedChans[i].Handle := handle;
      TrackedChans[i].SoundID := id;
      TrackedChans[i].Owner := owner;
      if (id >= 0) and (id <= High(e_SoundsArray)) then
        Inc(e_SoundsArray[id].nRefs);
      Exit(i);
    end;
  end;
end;

function e_InitSoundSystem(NoOutput: Boolean): Boolean;
var
  i: Integer;
begin
  for i := 0 to MAX_TRACKED_CHANS - 1 do
  begin
    TrackedChans[i].Handle := 0;
    TrackedChans[i].SoundID := NO_SOUND_ID;
    TrackedChans[i].Owner := nil;
  end;
  SoundMuted := False;
  SoundInited := (web_snd_init(Ord(NoOutput)) <> 0);
  if SoundInited then
    e_WriteLog('Web Audio sound system initialized.', TMsgType.Notify)
  else
    e_WriteLog('Web Audio sound system disabled.', TMsgType.Warning);
  Result := SoundInited;
end;

function e_LoadSound(FileName: String; var ID: TSoundID; isMusic: Boolean;
  ForceNoLoop: Boolean): Boolean;
var
  st: TStream;
  len: LongInt;
  buf: Pointer;
begin
  Result := False;
  ID := NO_SOUND_ID;
  if not SoundInited then Exit;
  try
    st := openDiskFileRO(FileName);
    if st = nil then Exit;
    try
      len := st.Size;
      if len <= 0 then Exit;
      GetMem(buf, len);
      st.ReadBuffer(buf^, len);
    finally
      st.Free();
    end;
    Result := e_LoadSoundMem(buf, len, ID, isMusic, ForceNoLoop);
  except
    Result := False;
  end;
end;

function e_LoadSoundMem(pData: Pointer; Length: Integer; var ID: TSoundID; isMusic: Boolean;
  ForceNoLoop: Boolean): Boolean;
var
  slot: TSoundID;
  ok: cint;
begin
  Result := False;
  ID := NO_SOUND_ID;
  if (pData = nil) or (Length <= 0) then
  begin
    if pData <> nil then FreeMem(pData);
    Exit;
  end;

  if not SoundInited then
  begin
    FreeMem(pData);
    Exit;
  end;

  slot := FindFreeSoundSlot();
  ok := web_snd_load_mem(cint(slot), pData, cint(Length), Ord(isMusic), Ord(isMusic and not ForceNoLoop));
  FreeMem(pData); // Ownership always transferred to e_LoadSoundMem

  if ok <> 0 then
  begin
    e_SoundsArray[slot].Active := True;
    e_SoundsArray[slot].isMusic := isMusic;
    e_SoundsArray[slot].Loops := isMusic and (not ForceNoLoop);
    e_SoundsArray[slot].nRefs := 0;
    ID := slot;
    Result := True;
  end;
end;

function PlayInternal(ID: TSoundID; Pan, Volume: Single; StartPosMs: DWORD; Owner: TBasicSound): Integer;
var
  handle: cint;
begin
  Result := -1;
  if not SoundInited then Exit;
  if (ID < 0) or (ID > High(e_SoundsArray)) or (not e_SoundsArray[ID].Active) then Exit;
  if SoundMuted then Volume := 0.0;
  handle := web_snd_play(cint(ID), Pan, Volume, StartPosMs);
  if handle > 0 then
    Result := RegisterChannel(handle, ID, Owner);
end;

function e_PlaySound(ID: TSoundID): Integer;
begin
  Result := PlayInternal(ID, 0.0, 1.0, 0, nil);
end;

function e_PlaySoundPan(ID: TSoundID; Pan: Single): Integer;
begin
  Result := PlayInternal(ID, Pan, 1.0, 0, nil);
end;

function e_PlaySoundVolume(ID: TSoundID; Volume: Single): Integer;
begin
  Result := PlayInternal(ID, 0.0, Volume, 0, nil);
end;

function e_PlaySoundPanVolume(ID: TSoundID; Pan, Volume: Single): Integer;
begin
  Result := PlayInternal(ID, Pan, Volume, 0, nil);
end;

procedure e_ModifyChannelsVolumes(SoundMod: Single; setMode: Boolean);
begin
  if not SoundInited then Exit;
  web_snd_modify_volumes(SoundMod, Ord(setMode));
end;

procedure e_MuteChannels(Enable: Boolean);
begin
  if SoundMuted = Enable then Exit;
  SoundMuted := Enable;
  if SoundInited then
    web_snd_mute_all(Ord(Enable));
end;

procedure e_StopChannels();
var
  i: Integer;
begin
  if SoundInited then
    web_snd_stop_all();
  for i := 0 to MAX_TRACKED_CHANS - 1 do
    ClearTrackSlot(i);
end;

procedure e_DeleteSound(ID: TSoundID);
var
  i: Integer;
begin
  if (ID < 0) or (ID > High(e_SoundsArray)) then Exit;
  if not e_SoundsArray[ID].Active then Exit;

  for i := 0 to MAX_TRACKED_CHANS - 1 do
    if (TrackedChans[i].Handle > 0) and (TrackedChans[i].SoundID = ID) then
    begin
      if SoundInited then web_snd_stop(TrackedChans[i].Handle);
      ClearTrackSlot(i);
    end;

  if SoundInited then
    web_snd_delete(cint(ID));

  e_SoundsArray[ID].Active := False;
  e_SoundsArray[ID].nRefs := 0;
end;

procedure e_RemoveAllSounds();
var
  i: Integer;
begin
  e_StopChannels();
  for i := 0 to High(e_SoundsArray) do
    if e_SoundsArray[i].Active then
      e_DeleteSound(i);
  SetLength(e_SoundsArray, 0);
end;

procedure e_ReleaseSoundSystem();
begin
  e_RemoveAllSounds();
  if SoundInited then
  begin
    web_snd_release();
    SoundInited := False;
  end;
end;

procedure e_SoundUpdate();
var
  i: Integer;
begin
  if not SoundInited then Exit;
  web_snd_update();
  for i := 0 to MAX_TRACKED_CHANS - 1 do
  begin
    if TrackedChans[i].Handle > 0 then
    begin
      if (web_snd_is_playing(TrackedChans[i].Handle) = 0) and
         (web_snd_is_paused(TrackedChans[i].Handle) = 0) then
        ClearTrackSlot(i);
    end;
  end;
end;

////////////////////////////////////////////////////////////////////////////////////////////////////
// TBasicSound
////////////////////////////////////////////////////////////////////////////////////////////////////

constructor TBasicSound.Create();
begin
  FID := NO_SOUND_ID;
  FMusic := False;
  FChan := -1;
  FPosition := 0;
  FMuted := False;
  FOldGain := 1.0;
end;

destructor TBasicSound.Destroy();
begin
  FreeSound();
  inherited;
end;

function TBasicSound.InvalidChan(): Boolean; inline;
begin
  Result := (FChan < 0) or (FChan >= MAX_TRACKED_CHANS) or
            (TrackedChans[FChan].Handle <= 0) or
            (TrackedChans[FChan].Owner <> Self);
end;

procedure TBasicSound.FreeSound();
begin
  if FID = NO_SOUND_ID then Exit;
  Stop();
  FID := NO_SOUND_ID;
  FMusic := False;
  FPosition := 0;
end;

function TBasicSound.RawPlay(Pan: Single; Volume: Single; aPos: DWORD): Boolean;
begin
  Result := False;
  if (FID = NO_SOUND_ID) or (not SoundInited) then Exit;
  if (FID < 0) or (FID > High(e_SoundsArray)) or (not e_SoundsArray[FID].Active) then Exit;

  if (not FMusic) and (e_SoundsArray[FID].nRefs >= gMaxSimSounds) then
  begin
    Result := True;
    Exit;
  end;

  if not InvalidChan() then
    Stop();

  FChan := PlayInternal(FID, Pan, Volume, aPos, Self);
  Result := (FChan >= 0);
end;

procedure TBasicSound.SetID(ID: TSoundID);
begin
  FreeSound();
  if (ID = NO_SOUND_ID) or (ID < 0) or (ID > High(e_SoundsArray)) then Exit;
  FID := ID;
  FMusic := e_SoundsArray[ID].isMusic;
end;

function TBasicSound.IsPlaying(): Boolean;
begin
  if InvalidChan() or (not SoundInited) then Exit(False);
  Result := web_snd_is_playing(TrackedChans[FChan].Handle) <> 0;
end;

procedure TBasicSound.Stop();
begin
  if InvalidChan() then Exit;
  if SoundInited then
  begin
    FPosition := web_snd_get_pos(TrackedChans[FChan].Handle);
    web_snd_stop(TrackedChans[FChan].Handle);
  end;
  ClearTrackSlot(FChan);
  FChan := -1;
end;

function TBasicSound.IsPaused(): Boolean;
begin
  if InvalidChan() or (not SoundInited) then Exit(False);
  Result := web_snd_is_paused(TrackedChans[FChan].Handle) <> 0;
end;

procedure TBasicSound.Pause(Enable: Boolean);
begin
  if InvalidChan() or (not SoundInited) then Exit;
  web_snd_pause(TrackedChans[FChan].Handle, Ord(Enable));
end;

function TBasicSound.GetVolume(): Single;
begin
  if InvalidChan() or (not SoundInited) then Exit(0.0);
  Result := web_snd_get_volume(TrackedChans[FChan].Handle);
end;

procedure TBasicSound.SetVolume(Volume: Single);
begin
  if InvalidChan() or (not SoundInited) then Exit;
  web_snd_set_volume(TrackedChans[FChan].Handle, Volume);
end;

function TBasicSound.GetPan(): Single;
begin
  if InvalidChan() or (not SoundInited) then Exit(0.0);
  Result := web_snd_get_pan(TrackedChans[FChan].Handle);
end;

procedure TBasicSound.SetPan(Pan: Single);
begin
  if InvalidChan() or (not SoundInited) then Exit;
  web_snd_set_pan(TrackedChans[FChan].Handle, Pan);
end;

function TBasicSound.IsMuted(): Boolean;
begin
  if InvalidChan() then Exit(False);
  Result := FMuted;
end;

procedure TBasicSound.Mute(Enable: Boolean);
begin
  if InvalidChan() or (not SoundInited) then Exit;
  if Enable then
  begin
    FOldGain := GetVolume();
    FMuted := True;
    SetVolume(0.0);
  end
  else if FMuted then
  begin
    FMuted := False;
    SetVolume(FOldGain);
  end;
end;

function TBasicSound.GetPosition(): DWORD;
begin
  if InvalidChan() or (not SoundInited) then Exit(FPosition);
  FPosition := web_snd_get_pos(TrackedChans[FChan].Handle);
  Result := FPosition;
end;

procedure TBasicSound.SetPosition(aPos: DWORD);
begin
  FPosition := aPos;
  if InvalidChan() or (not SoundInited) then Exit;
  web_snd_set_pos(TrackedChans[FChan].Handle, aPos);
end;

procedure TBasicSound.SetPriority(priority: Cardinal);
begin
end;

end.
