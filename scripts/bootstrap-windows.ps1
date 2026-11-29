$ErrorActionPreference = "Continue"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$venvPy = Join-Path $root ".venv\Scripts\python.exe"
if (-not (Test-Path $venvPy)) {
    Write-Host "=== Provisioning local Python .venv on C: for built-in BLE/USB support ===" -ForegroundColor Cyan
    $sysPy = $null
    foreach ($cmd in @("py", "python")) {
        $c = Get-Command $cmd -ErrorAction SilentlyContinue
        if ($c -and $c.Source -notmatch "WindowsApps" -and $c.Source -like "C:\*") { $sysPy = $c.Source; break }
    }
    if (-not $sysPy) {
        $found = Get-ChildItem "$env:LOCALAPPDATA\Programs\Python\Python3*\python.exe", "C:\Python3*\python.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($found) { $sysPy = $found.FullName }
    }
    if (-not $sysPy) {
        Write-Host "Installing Python 3.12 on C: via winget..." -ForegroundColor Yellow
        winget install -e --id Python.Python.3.12 --scope user --silent --accept-package-agreements --accept-source-agreements
        $found = Get-ChildItem "$env:LOCALAPPDATA\Programs\Python\Python3*\python.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($found) { $sysPy = $found.FullName }
    }
    if ($sysPy -match "\\py\.exe$") { & $sysPy -3 -m venv "$root\.venv" } else { & $sysPy -m venv "$root\.venv" }
    & $venvPy -m pip install -q --upgrade pip
    & $venvPy -m pip install -q -r "$root\bridge\requirements.txt"
}

# Register hidden Startup VBS so Host BLE + Auto-Browser always run automatically without clicking any .bat
$startupVbs = Join-Path ([Environment]::GetFolderPath("Startup")) "MeshMaps-Daemon.vbs"
$daemonPath = Join-Path $root "scripts\meshmaps-daemon.ps1"
$vbsBody = "CreateObject(""WScript.Shell"").Run ""powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File """"$daemonPath"""""", 0, False"
[IO.File]::WriteAllText($startupVbs, $vbsBody, [Text.Encoding]::ASCII)

# Launch hidden daemon now
wscript.exe "$startupVbs"

# Reset boot marker so starting/recreating meshmaps-ui pops open browser automatically
Remove-Item "$root\data\ui\.last_opened_boot" -Force -ErrorAction SilentlyContinue
docker compose up -d --build