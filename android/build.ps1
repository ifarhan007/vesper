# Builds the VESPER phone app into an installable APK.
#
#   powershell -ExecutionPolicy Bypass -File android\build.ps1
#
# No Android Studio and no Gradle: the app is one Java file with no libraries,
# so it is put together directly with the Android SDK's own tools. It needs the
# SDK in D:\VESPER\android-sdk (or $env:ANDROID_SDK_ROOT) and a JDK 17 or newer
# (the one inside IntelliJ IDEA is used if JAVA_HOME is not set).

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here

$sdk = if ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { Join-Path (Split-Path -Parent $root) 'android-sdk' }
$bt = Join-Path $sdk 'build-tools\37.0.0'
$androidJar = Join-Path $sdk 'platforms\android-34\android.jar'
if (-not (Test-Path $androidJar)) { throw "Android SDK not found at $sdk" }

$jdk = $env:JAVA_HOME
if (-not $jdk -or -not (Test-Path "$jdk\bin\javac.exe")) {
  $jdk = Get-ChildItem 'C:\Program Files\JetBrains' -Directory -ErrorAction SilentlyContinue |
    ForEach-Object { Join-Path $_.FullName 'jbr' } | Where-Object { Test-Path "$_\bin\javac.exe" } | Select-Object -First 1
}
if (-not $jdk) { throw 'No JDK found. Set JAVA_HOME to a JDK 17 or newer.' }
$env:JAVA_HOME = $jdk
$env:Path = "$jdk\bin;$env:Path"

function Run([string]$what, [scriptblock]$cmd) {
  & $cmd
  if ($LASTEXITCODE -ne 0) { throw "$what failed (exit $LASTEXITCODE)" }
}

$out = Join-Path $here 'build'
if (Test-Path $out) { Remove-Item -Recurse -Force $out }
New-Item -ItemType Directory -Force "$out\classes", "$out\gen", "$out\dex" | Out-Null

# 1. Resources and the manifest.
Run 'aapt2 compile' { & "$bt\aapt2.exe" compile --dir "$here\res" -o "$out\res.zip" }
Run 'aapt2 link' {
  & "$bt\aapt2.exe" link -o "$out\base.apk" -I $androidJar --manifest "$here\AndroidManifest.xml" `
    -A "$here\assets" --java "$out\gen" --min-sdk-version 29 --target-sdk-version 34 `
    --version-code 1 --version-name 1.0 "$out\res.zip"
}

# 2. The code.
$sources = @(Get-ChildItem "$here\src", "$out\gen" -Recurse -Filter *.java | ForEach-Object { $_.FullName })
Run 'javac' { & "$jdk\bin\javac.exe" -nowarn -Xlint:-options -source 8 -target 8 -classpath $androidJar -d "$out\classes" $sources }
$classes = @(Get-ChildItem "$out\classes" -Recurse -Filter *.class | ForEach-Object { $_.FullName })
Run 'd8' { & "$bt\d8.bat" --release --lib $androidJar --min-api 29 --output "$out\dex" $classes }

# 3. Put the code into the package.
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::Open("$out\base.apk", 'Update')
try {
  [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, "$out\dex\classes.dex", 'classes.dex', 'Optimal')
} finally { $zip.Dispose() }

# 4. Align and sign. The signing key is made once and kept beside this script
#    (both files end in .local, so git ignores them). Keep them: an update must
#    be signed with the same key or Android will refuse to install over the old
#    app.
Run 'zipalign' { & "$bt\zipalign.exe" -f -p 4 "$out\base.apk" "$out\aligned.apk" }

$keystore = Join-Path $here 'keystore.local'
$passFile = Join-Path $here 'keystore-pass.local'
if (-not (Test-Path $keystore)) {
  $bytes = New-Object byte[] 24
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  [IO.File]::WriteAllText($passFile, [Convert]::ToBase64String($bytes).Replace('/', 'x').Replace('+', 'y').Replace('=', ''))
  $pass = [IO.File]::ReadAllText($passFile)
  Run 'keytool' {
    & "$jdk\bin\keytool.exe" -genkeypair -keystore $keystore -storetype PKCS12 -alias vesper -keyalg RSA -keysize 2048 `
      -validity 10000 -storepass $pass -keypass $pass -dname 'CN=VESPER Remote' | Out-Null
  }
}

$apk = Join-Path $root 'Vesper.apk'
Run 'apksigner' {
  & "$bt\apksigner.bat" sign --ks $keystore --ks-key-alias vesper --ks-pass "file:$passFile" `
    --out $apk "$out\aligned.apk"
}
Run 'apksigner verify' { & "$bt\apksigner.bat" verify $apk }
Remove-Item -Force "$apk.idsig" -ErrorAction SilentlyContinue

"Built $apk ($([math]::Round((Get-Item $apk).Length / 1KB)) KB)"
