#ifndef Payload
  #error Payload must name the verified Shop POS application directory
#endif
#ifndef Output
  #error Output must name the artifact output directory
#endif
#ifndef AppRelease
  #define AppRelease "1.0.0"
#endif
[Setup]
AppId={{42df49bf-db87-4125-8b4c-98232d8761ce}
AppName=Shop POS
AppVersion={#AppRelease}
AppPublisher=SalamTech
DefaultDirName={localappdata}\Programs\SalamTech\ShopPOS\{#AppRelease}
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible and not arm64
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.19045
OutputDir={#Output}
OutputBaseFilename=ShopPOS-{#AppRelease}-win-x64-setup
Compression=lzma2/fast
SolidCompression=yes
LZMANumBlockThreads=1
LZMADictionarySize=16384
CloseApplications=no
RestartApplications=no
DisableProgramGroupPage=yes
SetupMutex=Local\ShopPOS-Shop-Installer-v1
AppMutex=Local\ShopPOS-Shop-Desktop-v1
UninstallDisplayName=Shop POS {#AppRelease} (shop data retained)
UninstallDisplayIcon={app}\resources\app\shop-logo.ico
InfoBeforeFile={#Payload}\SHOP-README.txt
WizardStyle=modern
SetupIconFile={#Payload}\resources\app\shop-logo.ico
[Files]
Source: "{#Payload}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
[Icons]
Name: "{autodesktop}\Shop POS"; Filename: "{app}\Shop POS.exe"; WorkingDir: "{app}"; IconFilename: "{app}\resources\app\shop-logo.ico"
Name: "{userprograms}\SalamTech\Shop POS"; Filename: "{app}\Shop POS.exe"; WorkingDir: "{app}"; IconFilename: "{app}\resources\app\shop-logo.ico"
[Code]
// One setup for a new install, an update and a reinstall after uninstall.
// Shop data (ShopPOSData\1.0.0: database, passwords, keys, backups) is never opened, moved or
// deleted here; the updated program simply finds it again. Only PROGRAM folders are touched:
//   ShopPOS\1.0.0           the program (must hold exactly the new files: startup checks every file)
//   ShopPOS\1.0.0-previous  the program it replaced, kept for a manual rollback
var
  ProgramDir, PreviousDir: String;
  MovedPrevious, Finished: Boolean;

function ProgramPath(): String;
begin
  Result := ExpandConstant('{localappdata}\Programs\SalamTech\ShopPOS\1.0.0');
end;
function PreviousPath(): String;
begin
  Result := ExpandConstant('{localappdata}\Programs\SalamTech\ShopPOS\1.0.0-previous');
end;

function InitializeUninstall(): Boolean;
begin
  CreateMutex('Local\ShopPOS-Shop-Installer-v1');
  Result := True;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  // The retained previous program is removed with the program. Shop data stays.
  if (CurUninstallStep = usPostUninstall) and DirExists(PreviousPath()) then
    DelTree(PreviousPath(), True, True, True);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  ProgramDir := ProgramPath();
  PreviousDir := PreviousPath();
  if CompareText(ExpandConstant('{app}'), ProgramDir) <> 0 then
    Result := 'Only the Shop POS 1.0.0 installation path is allowed.'
  else if Length(ExpandConstant('{localappdata}\Programs\SalamTech\ShopPOSData\1.0.0\test-results\sqlite-b1b-part1\b999999999')) > 120 then
    Result := 'Protected shop backup path budget exceeded.'
  else if FileExists(ProgramDir) or FileExists(PreviousDir) then
    Result := 'A file is in the way of the Shop POS program folder. Nothing was changed.'
  else if DirExists(ProgramDir) then
  begin
    // Update or repair: set the current program aside instead of copying over it.
    if DirExists(PreviousDir) and not DelTree(PreviousDir, True, True, True) then
      Result := 'An older saved copy of the Shop POS program could not be removed. Close Shop POS and run this setup again. Shop data was not changed.'
    else if not RenameFile(ProgramDir, PreviousDir) then
      Result := 'Shop POS is still open or its files are in use. Close Shop POS and run this setup again. Shop data was not changed.'
    else
      MovedPrevious := True;
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
    Finished := True;
end;

procedure DeinitializeSetup();
begin
  // Cancelled or failed after the old program was set aside: put the old program back.
  if MovedPrevious and not Finished and DirExists(PreviousDir) then
  begin
    if DirExists(ProgramDir) then
      DelTree(ProgramDir, True, True, True);
    RenameFile(PreviousDir, ProgramDir);
  end;
end;
// No data-directory files, SQL, migrations, credential provisioning, trust changes,
// automatic launch, force-kill, [InstallDelete] or [UninstallDelete] operations.
