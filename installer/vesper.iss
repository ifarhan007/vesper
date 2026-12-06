; Vesper — Inno Setup script. Built by installer\build.ps1; do not run alone.
;
; A per-user install: it goes in the person's own Programs folder and needs no
; administrator rights. Their settings, memory and reminders live separately
; in %LOCALAPPDATA%\Vesper, so an update never touches them, and the
; uninstaller asks before deleting them.

#define AppName "Vesper"
#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif
#define AppPublisher "Farhan"
#define AppExe "Vesper.exe"

[Setup]
AppId={{6F2E3B9A-4C1D-4E8B-9A57-2D3C8F1B7E40}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
AppPublisherURL=https://github.com/adewaskar/jarvis
DefaultDirName={localappdata}\Programs\{#AppName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
OutputDir=output
OutputBaseFilename=Vesper-Setup-{#AppVersion}
SetupIconFile=stage\vesper.ico
UninstallDisplayIcon={app}\{#AppExe}
UninstallDisplayName={#AppName}
LicenseFile=stage\LICENSE
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
; A running Vesper is closed by the [Code] below rather than by asking the
; person to do it: the tray app, the brain and the window all hold files open.
CloseApplications=no
#ifdef SIGN
; Code signing: build.ps1 defines SIGN when a certificate is configured.
SignTool=vesper
SignedUninstaller=yes
#endif

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Shortcuts:"

[InstallDelete]
; The previous version's interface files, whose names change with every build.
Type: filesandordirs; Name: "{app}\dist"

[Files]
Source: "stage\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\{#AppExe}"; WorkingDir: "{app}"
Name: "{group}\About and licences"; Filename: "{app}\THIRD_PARTY_NOTICES.txt"
Name: "{group}\Uninstall {#AppName}"; Filename: "{uninstallexe}"
Name: "{userdesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
; George, the natural voice, is made on the processor by a library that needs
; a recent Microsoft Visual C++ runtime. Only when this PC's is too old, it is
; installed through Windows' own installer, straight from Microsoft (Windows
; asks for permission). If that is not possible, Vesper uses the Windows voice.
Filename: "{sys}\cmd.exe"; Parameters: "/c winget install --id Microsoft.VCRedist.2015+.x64 --exact --silent --accept-package-agreements --accept-source-agreements --disable-interactivity"; StatusMsg: "Updating the Microsoft Visual C++ runtime for Vesper's voice..."; Flags: runhidden waituntilterminated; Check: NeedsVCRuntime
Filename: "{app}\{#AppExe}"; Description: "Start {#AppName} and set it up"; Flags: nowait postinstall skipifsilent

[UninstallRun]
; "Start with Windows", if it was turned on in settings.
Filename: "{sys}\reg.exe"; Parameters: "delete HKCU\Software\Microsoft\Windows\CurrentVersion\Run /v Vesper /f"; Flags: runhidden; RunOnceId: "RemoveStartup"

[Code]
{ True when the Visual C++ runtime is missing or older than 14.40, the oldest
  the voice library loads with. Measured: 14.29 fails to load it. }
function NeedsVCRuntime(): Boolean;
var
  Major, Minor: Cardinal;
begin
  Result := True;
  if RegQueryDWordValue(HKLM64, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64', 'Major', Major) and
     RegQueryDWordValue(HKLM64, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64', 'Minor', Minor) then
    Result := (Major < 14) or ((Major = 14) and (Minor < 40));
end;

{ Close a running Vesper: the tray app and everything it started (the brain,
  the interface server, his window), so their files can be replaced or removed. }
procedure CloseVesper();
var
  Code: Integer;
begin
  if Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /T /IM Vesper.exe', '', SW_HIDE, ewWaitUntilTerminated, Code) then
    if Code = 0 then
      Sleep(2000);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  CloseVesper();
  Result := '';
end;

function InitializeUninstall(): Boolean;
begin
  CloseVesper();
  Result := True;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Data: String;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    Data := ExpandConstant('{localappdata}\Vesper');
    if DirExists(Data) and not UninstallSilent then
      if MsgBox('Also delete your Vesper settings, API key, memory, reminders and paired phones?' + #13#10 + #13#10 +
                'Choose No to keep them for a later reinstall.', mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
        DelTree(Data, True, True, True);
  end;
end;
