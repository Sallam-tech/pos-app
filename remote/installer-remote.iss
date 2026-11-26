#ifndef Payload
  #error Payload must name the assembled Shop POS Remote directory
#endif
#ifndef Output
  #error Output must name the artifact output directory
#endif
#ifndef AppRelease
  #define AppRelease "1.0.0"
#endif
[Setup]
AppId={{7b1c5a2e-3f46-4d0e-9a8b-52e0c1d97a64}
AppName=Shop POS Remote
AppVersion={#AppRelease}
AppPublisher=SalamTech
DefaultDirName={localappdata}\Programs\SalamTech\ShopPOSRemote\{#AppRelease}
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible and not arm64
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.19045
OutputDir={#Output}
OutputBaseFilename=ShopPOSRemote-{#AppRelease}-win-x64-setup
Compression=lzma2/fast
SolidCompression=yes
CloseApplications=no
RestartApplications=no
DisableProgramGroupPage=yes
SetupMutex=Local\ShopPOS-Remote-Installer-v1
AppMutex=Local\ShopPOS-Remote-Desktop-v1
UninstallDisplayName=Shop POS Remote {#AppRelease}
UninstallDisplayIcon={app}\resources\app\shop-logo.ico
WizardStyle=modern
SetupIconFile={#Payload}\resources\app\shop-logo.ico
[Files]
Source: "{#Payload}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
[Icons]
Name: "{autodesktop}\Shop POS Remote"; Filename: "{app}\Shop POS Remote.exe"; WorkingDir: "{app}"; IconFilename: "{app}\resources\app\shop-logo.ico"
Name: "{userprograms}\SalamTech\Shop POS Remote"; Filename: "{app}\Shop POS Remote.exe"; WorkingDir: "{app}"; IconFilename: "{app}\resources\app\shop-logo.ico"
