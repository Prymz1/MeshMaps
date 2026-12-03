$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$srcIcon = if ($args.Count -gt 0 -and (Test-Path $args[0])) { $args[0] } else { Join-Path $repoRoot "ui\assets\meshmaps-icon.png" }
$resRoot = Join-Path (Split-Path -Parent $PSScriptRoot) "android\app\src\main\res"

if (-not (Test-Path $resRoot)) {
    throw "Android res directory not found: $resRoot"
}

$sizes = @{
    "mipmap-mdpi"    = @{ legacy = 48;  fg = 108 }
    "mipmap-hdpi"    = @{ legacy = 72;  fg = 162 }
    "mipmap-xhdpi"   = @{ legacy = 96;  fg = 216 }
    "mipmap-xxhdpi"  = @{ legacy = 144; fg = 324 }
    "mipmap-xxxhdpi" = @{ legacy = 192; fg = 432 }
}

$src = [System.Drawing.Bitmap]::FromFile($srcIcon)

foreach ($dirName in $sizes.Keys) {
    $targetDir = Join-Path $resRoot $dirName
    New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
    $legSz = $sizes[$dirName].legacy
    $fgSz  = $sizes[$dirName].fg

    foreach ($outName in @("ic_launcher.png", "ic_launcher_round.png")) {
        $bmp = New-Object System.Drawing.Bitmap($legSz, $legSz, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g.DrawImage($src, 0, 0, $legSz, $legSz)
        $bmp.Save((Join-Path $targetDir $outName), [System.Drawing.Imaging.ImageFormat]::Png)
        $g.Dispose()
        $bmp.Dispose()
    }

    # Adaptive icon foreground (66% safe zone centered inside 108dp canvas)
    $fgBmp = New-Object System.Drawing.Bitmap($fgSz, $fgSz, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $fgG = [System.Drawing.Graphics]::FromImage($fgBmp)
    $fgG.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $fgG.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $inset = [int]([Math]::Round($fgSz * 0.16))
    $inner = $fgSz - ($inset * 2)
    $fgG.DrawImage($src, $inset, $inset, $inner, $inner)
    $fgBmp.Save((Join-Path $targetDir "ic_launcher_foreground.png"), [System.Drawing.Imaging.ImageFormat]::Png)
    $fgG.Dispose()
    $fgBmp.Dispose()
}

$src.Dispose()

$bgXmlPath = Join-Path $resRoot "values\ic_launcher_background.xml"
if (Test-Path $bgXmlPath) {
    $xml = '<?xml version="1.0" encoding="utf-8"?>' + "`n" + '<resources>' + "`n" + '    <color name="ic_launcher_background">#0D1524</color>' + "`n" + '</resources>' + "`n"
    [System.IO.File]::WriteAllText($bgXmlPath, $xml, (New-Object System.Text.UTF8Encoding($false)))
}

Write-Host "[icons] Generated MeshMaps Android launcher mipmaps from $srcIcon"
