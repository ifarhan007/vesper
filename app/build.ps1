# Builds VESPER.exe — the double-click launcher — and its icon.
#
#   powershell -ExecutionPolicy Bypass -File app\build.ps1
#
# Uses only what Windows already has: the C# compiler in the .NET Framework,
# and System.Drawing to paint the icon. Add -Shortcuts to also put a shortcut
# on the Desktop and in the Start menu.

param([switch]$Shortcuts)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
Add-Type -AssemblyName System.Drawing

# -- the icon: the evening star over a crescent, at each size Windows asks for

function New-Reactor([int]$size) {
  # Drawn at four times the size and scaled down: the crescent is a cut-out
  # region, and regions have hard edges; shrinking smooths every edge evenly.
  $big = New-Star ($size * 4)
  $bmp = New-Object Drawing.Bitmap $size, $size, ([Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = 'HighQualityBicubic'
  $g.PixelOffsetMode = 'HighQuality'
  $g.CompositingQuality = 'HighQuality'
  $g.Clear([Drawing.Color]::Transparent)
  $g.DrawImage($big, 0, 0, $size, $size)
  $g.Dispose()
  $big.Dispose()
  return $bmp
}

function New-Star([int]$size) {
  $bmp = New-Object Drawing.Bitmap $size, $size, ([Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.Clear([Drawing.Color]::Transparent)
  $s = $size / 256.0
  $violet = [Drawing.Color]::FromArgb(167, 123, 255)
  $gold = [Drawing.Color]::FromArgb(255, 207, 112)

  # A deep indigo disc with a fine violet rim.
  $disc = New-Object Drawing.Drawing2D.GraphicsPath
  $disc.AddEllipse(6 * $s, 6 * $s, 244 * $s, 244 * $s)
  $fill = New-Object Drawing.Drawing2D.PathGradientBrush $disc
  $fill.CenterColor = [Drawing.Color]::FromArgb(40, 24, 82)
  $fill.SurroundColors = @([Drawing.Color]::FromArgb(14, 8, 34))
  $g.FillPath($fill, $disc)
  $g.DrawEllipse((New-Object Drawing.Pen ([Drawing.Color]::FromArgb(143, 98, 240)), ([Math]::Max(1, 7 * $s))), 10 * $s, 10 * $s, 236 * $s, 236 * $s)

  # The crescent: one circle with another, offset, taken out of it.
  $outer = New-Object Drawing.Drawing2D.GraphicsPath
  $outer.AddEllipse(48 * $s, 56 * $s, 150 * $s, 150 * $s)
  $inner = New-Object Drawing.Drawing2D.GraphicsPath
  $inner.AddEllipse(86 * $s, 34 * $s, 140 * $s, 140 * $s)
  $moon = New-Object Drawing.Region $outer
  $moon.Exclude($inner)
  $g.FillRegion((New-Object Drawing.SolidBrush $violet), $moon)

  # The evening star: four long points, gold, with a white heart.
  $cx = 172 * $s; $cy = 84 * $s; $long = 58 * $s; $short = 13 * $s
  $points = New-Object 'System.Drawing.PointF[]' 8
  for ($i = 0; $i -lt 8; $i++) {
    $angle = [Math]::PI / 4 * $i - [Math]::PI / 2
    $r = if ($i % 2 -eq 0) { $long } else { $short }
    $points[$i] = New-Object Drawing.PointF ([single]($cx + [Math]::Cos($angle) * $r)), ([single]($cy + [Math]::Sin($angle) * $r))
  }
  $g.FillPolygon((New-Object Drawing.SolidBrush $gold), $points)
  $dot = [Math]::Max(1.5, 12 * $s)
  $g.FillEllipse([Drawing.Brushes]::White, $cx - $dot / 2, $cy - $dot / 2, $dot, $dot)
  $g.Dispose()
  return $bmp
}

# An .ico is a small directory followed by one bitmap per size. Each bitmap is
# stored upside down with its height doubled, followed by a transparency mask
# that 32-bit icons leave empty.
function Get-IconImage([Drawing.Bitmap]$bmp) {
  $n = $bmp.Width
  $ms = New-Object IO.MemoryStream
  $w = New-Object IO.BinaryWriter $ms
  $w.Write([int]40); $w.Write([int]$n); $w.Write([int]($n * 2)); $w.Write([int16]1); $w.Write([int16]32)
  $w.Write([int]0); $w.Write([int]0); $w.Write([int]0); $w.Write([int]0); $w.Write([int]0); $w.Write([int]0)
  $rect = New-Object Drawing.Rectangle 0, 0, $n, $n
  $data = $bmp.LockBits($rect, 'ReadOnly', 'Format32bppArgb')
  $row = New-Object byte[] ($n * 4)
  for ($y = $n - 1; $y -ge 0; $y--) {
    [Runtime.InteropServices.Marshal]::Copy([IntPtr]($data.Scan0.ToInt64() + $y * $data.Stride), $row, 0, $row.Length)
    $w.Write($row)
  }
  $bmp.UnlockBits($data)
  $maskRow = [int]([Math]::Ceiling($n / 32.0) * 4)
  $w.Write((New-Object byte[] ($maskRow * $n)))
  $w.Flush()
  return , $ms.ToArray()
}

$sizes = 16, 24, 32, 48, 64, 128, 256
$images = foreach ($size in $sizes) { , (Get-IconImage (New-Reactor $size)) }
$ico = Join-Path $here 'vesper.ico'
$fs = [IO.File]::Create($ico)
$w = New-Object IO.BinaryWriter $fs
$w.Write([int16]0); $w.Write([int16]1); $w.Write([int16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
  $dim = if ($sizes[$i] -ge 256) { 0 } else { $sizes[$i] }
  $w.Write([byte]$dim); $w.Write([byte]$dim); $w.Write([byte]0); $w.Write([byte]0)
  $w.Write([int16]1); $w.Write([int16]32); $w.Write([int]$images[$i].Length); $w.Write([int]$offset)
  $offset += $images[$i].Length
}
foreach ($image in $images) { $w.Write($image) }
$w.Close()

# The same reactor for the page itself. A browser app window takes its title-
# bar and taskbar icon from the page, not from VESPER.exe, so without these
# the running window shows a blank square.
$public = Join-Path $root 'public'
foreach ($size in 32, 192, 512) {
  $png = New-Reactor $size
  $png.Save((Join-Path $public "vesper-star-$size.png"), [Drawing.Imaging.ImageFormat]::Png)
  $png.Dispose()
}
# The phone page's own icons, for installing it to a home screen. iPhones use
# the 180 px one, and fill its transparent corners with black — so these are
# drawn on the page's background colour rather than on transparency.
$mobile = Join-Path $root 'mobile'
foreach ($pair in @(@(180, 'star-icon-180.png'), @(192, 'star-icon.png'), @(512, 'star-icon-512.png'))) {
  $size = $pair[0]
  $art = New-Reactor $size
  $png = New-Object Drawing.Bitmap $size, $size
  $g = [Drawing.Graphics]::FromImage($png)
  $g.Clear([Drawing.Color]::FromArgb(11, 7, 32))
  $g.DrawImage($art, 0, 0, $size, $size)
  $g.Dispose()
  $art.Dispose()
  $png.Save((Join-Path $mobile $pair[1]), [Drawing.Imaging.ImageFormat]::Png)
  $png.Dispose()
}

# -- the program ------------------------------------------------------------

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (-not (Test-Path $csc)) { throw 'The .NET Framework C# compiler was not found.' }

$exe = Join-Path $root 'Vesper.exe'
& $csc /nologo /target:winexe /optimize+ "/out:$exe" "/win32icon:$ico" `
  /r:System.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll (Join-Path $here 'Launcher.cs')
if ($LASTEXITCODE -ne 0) { throw "The launcher did not compile (exit $LASTEXITCODE)." }
"Built $exe"

# -- shortcuts --------------------------------------------------------------

if ($Shortcuts) {
  $shell = New-Object -ComObject WScript.Shell
  $places = @(
    [Environment]::GetFolderPath('Desktop'),
    (Join-Path ([Environment]::GetFolderPath('Programs')) '')
  )
  foreach ($place in $places) {
    $link = $shell.CreateShortcut((Join-Path $place 'VESPER.lnk'))
    $link.TargetPath = $exe
    $link.WorkingDirectory = $root
    $link.IconLocation = "$exe,0"
    $link.Description = 'VESPER'
    $link.Save()
    "Shortcut: $($link.FullName)"
  }
}
