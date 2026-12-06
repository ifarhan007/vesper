# Builds the Vesper installer: installer\output\Vesper-Setup-<version>.exe
#
#   powershell -ExecutionPolicy Bypass -File installer\build.ps1
#
# Needs: Node.js and this project's node_modules (npm install), and Inno Setup 6.
# Optional: the Android SDK (to include the phone app), and a code-signing
# certificate (see DISTRIBUTING.md) — set VESPER_SIGN_PFX to a .pfx file and
# VESPER_SIGN_PASSWORD to its password, and everything is signed.

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
Set-Location $root

function Step($what) { Write-Host "`n== $what" -ForegroundColor Cyan }
function Run([string]$what, [scriptblock]$cmd) {
  & $cmd
  if ($LASTEXITCODE -ne 0) { throw "$what failed (exit $LASTEXITCODE)" }
}

$version = (Get-Content package.json -Raw | ConvertFrom-Json).version

# Nothing personal may be baked into a build that is given to other people.
Step 'Checking for personal settings'
if (Test-Path .env.local) { throw '.env.local exists in this folder. Move it away before building an installer: its VITE_ values would be built in.' }
Get-ChildItem Env: | Where-Object { $_.Name -like 'VITE_*' } | ForEach-Object { Remove-Item "Env:$($_.Name)" }

Step 'Launcher and icons'
Run 'launcher' { powershell -NoProfile -ExecutionPolicy Bypass -File app\build.ps1 }

Step 'Interface'
Run 'vendor runtimes' { node --input-type=module -e "const f = await import('./scripts/face.mjs'); f.vendorRuntimes(console.log)" }
Run 'type check' { npx tsc --noEmit -p tsconfig.app.json }
Run 'build' { node node_modules/vite/bin/vite.js build --logLevel warn }

Step 'Phone app'
$sdk = if ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { $null }
if (-not $sdk) { foreach ($c in (Join-Path (Split-Path -Parent $root) 'android-sdk'), 'D:\JARVIS\android-sdk') { if (Test-Path "$c\platforms") { $sdk = $c; break } } }
if ($sdk) {
  $env:ANDROID_SDK_ROOT = $sdk
  Run 'android' { powershell -NoProfile -ExecutionPolicy Bypass -File android\build.ps1 }
} else {
  Write-Host 'Android SDK not found: the installer will not include the phone app.' -ForegroundColor Yellow
}

Step 'Licences'
Run 'notices' { node installer\notices.mjs }

Step 'Tests'
Run 'tests' { node --test --test-force-exit test/ }

Step 'Staging'
Run 'stage' { node installer\stage.mjs }

Step 'Installer'
$iscc = @("$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe", "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe", "$env:ProgramFiles\Inno Setup 6\ISCC.exe") |
  Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $iscc) { throw 'Inno Setup 6 is not installed (winget install JRSoftware.InnoSetup).' }

$isccArgs = @("/DAppVersion=$version", '/Qp', 'installer\vesper.iss')
if ($env:VESPER_SIGN_PFX) {
  $signtool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" -ErrorAction SilentlyContinue | Sort-Object FullName | Select-Object -Last 1
  if (-not $signtool) { throw 'VESPER_SIGN_PFX is set but signtool.exe (Windows SDK) was not found.' }
  $sign = "`"$($signtool.FullName)`" sign /fd sha256 /tr http://timestamp.digicert.com /td sha256 /f `"$env:VESPER_SIGN_PFX`" /p `"$env:VESPER_SIGN_PASSWORD`" `$f"
  Run 'sign launcher' { & $signtool.FullName sign /fd sha256 /tr http://timestamp.digicert.com /td sha256 /f $env:VESPER_SIGN_PFX /p $env:VESPER_SIGN_PASSWORD installer\stage\Vesper.exe }
  $isccArgs = @('/DSIGN', "/Svesper=$sign") + $isccArgs
}
Run 'inno setup' { & $iscc @isccArgs }

$out = Get-Item "installer\output\Vesper-Setup-$version.exe"
"`nBuilt $($out.FullName) ($([math]::Round($out.Length / 1MB)) MB)"
