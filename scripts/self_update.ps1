param(
    [string]$TargetTag = ""
)

$ErrorActionPreference = "Stop"
$env:Path = "$env:Path;C:\Program Files\Docker\Docker\resources\bin"
$Root = Split-Path -Parent $PSScriptRoot
$DataUi = Join-Path $Root "data\ui"
New-Item -ItemType Directory -Force -Path $DataUi | Out-Null
$ProgFile = Join-Path $DataUi "update-progress.json"
$BootMarker = Join-Path $DataUi ".last_opened_boot"
$UpdLock = Join-Path $DataUi ".updating_lock"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-UpdateProgress([string]$State, [int]$Step, [string]$Msg) {
    $obj = @{
        state         = $State
        step          = $Step
        totalSteps    = 3
        targetVersion = if ($TargetTag) { $TargetTag } else { "latest" }
        message       = $Msg
        updatedAt     = [int][DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    }
    $json = $obj | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($ProgFile, $json, $Utf8NoBom)
}

[System.IO.File]::WriteAllText($UpdLock, "1", $Utf8NoBom)
Push-Location $Root
try {
    Start-Sleep -Milliseconds 500
    Write-UpdateProgress "running" 1 "Fetching latest release & tags from GitHub..."

    git fetch --tags --force origin
    if ($LASTEXITCODE -ne 0) { throw "git fetch failed." }

    $OldReqHash = if (Test-Path "bridge\requirements.txt") { (Get-FileHash "bridge\requirements.txt" -Algorithm SHA256).Hash } else { "" }

    git pull --rebase --autostash origin main
    if ($LASTEXITCODE -ne 0) { throw "git pull --rebase failed. Check local uncommitted changes." }

    if ((Test-Path "VERSION") -and (Test-Path "bridge")) {
        Copy-Item -Path "VERSION" -Destination "bridge\VERSION" -Force
    }

    $VenvPy = Join-Path $Root ".venv\Scripts\python.exe"
    $NewReqHash = if (Test-Path "bridge\requirements.txt") { (Get-FileHash "bridge\requirements.txt" -Algorithm SHA256).Hash } else { "" }
    if (($OldReqHash -ne $NewReqHash) -and (Test-Path $VenvPy)) {
        Write-UpdateProgress "running" 1 "Updating Python host dependencies..."
        & $VenvPy -m pip install -q -r "bridge\requirements.txt"
    }

    $NewVer = if (Test-Path "VERSION") { "v" + ((Get-Content "VERSION" -Raw).Trim().TrimStart("v")) } else { $TargetTag }
    Write-UpdateProgress "running" 2 "Rebuilding Docker containers for $NewVer..."

    docker compose up -d --build
    if ($LASTEXITCODE -ne 0) { throw "docker compose up -d --build failed." }

    # Update .last_opened_boot BEFORE releasing .updating_lock so meshmaps-daemon never opens a 2nd browser tab
    $UiInspect = docker inspect -f "{{.State.StartedAt}}" meshmaps-ui 2>$null
    if ($UiInspect) {
        [System.IO.File]::WriteAllText($BootMarker, $UiInspect.Trim(), $Utf8NoBom)
    }

    Write-UpdateProgress "running" 3 "Restarting Windows Host BLE bridge (:8651)..."
    $PortPids = @(Get-NetTCPConnection -LocalPort 8651 -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $_.OwningProcess -gt 4 } |
        Select-Object -ExpandProperty OwningProcess -Unique)
    foreach ($p in $PortPids) {
        taskkill.exe /F /T /PID $p 2>$null | Out-Null
    }
} catch {
    Write-UpdateProgress "error" 2 ("Update failed: " + $_.Exception.Message)
    Remove-Item $UpdLock -Force -ErrorAction SilentlyContinue
    Pop-Location
    exit 1
}

# Release .updating_lock so meshmaps-daemon.ps1 immediately respawns :8651 with updated Python code
Remove-Item $UpdLock -Force -ErrorAction SilentlyContinue

try {
    $VenvPy = Join-Path $Root ".venv\Scripts\python.exe"
    for ($i = 0; $i -lt 18; $i++) {
        Start-Sleep -Seconds 1
        $code = curl.exe -s -o NUL -w "%{http_code}" -m 2 "http://127.0.0.1:8651/api/status"
        if ($code -eq "200") { break }
        if ($i -eq 6 -and (Test-Path $VenvPy)) {
            $env:PYTHONIOENCODING = "utf-8"
            $env:MESHMAPS_DATA_DIR = $DataUi
            $env:MESHMAPS_BRIDGE_PORT = "8651"
            $env:MESHMAPS_BIND_HOST = "0.0.0.0"
            $env:MESHMAPS_RUNTIME = "windows-host-ble"
            $DaemonLog = Join-Path $DataUi "host_ble_daemon.log"
            $BridgePy = Join-Path $Root "bridge\mesh_talker.py"
            Start-Process -FilePath $VenvPy -ArgumentList "-u `"$BridgePy`"" -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardOutput $DaemonLog -RedirectStandardError "$DaemonLog.err" | Out-Null
        }
    }
    $DoneVer = if (Test-Path "VERSION") { "v" + ((Get-Content "VERSION" -Raw).Trim().TrimStart("v")) } else { $TargetTag }
    Write-UpdateProgress "complete" 3 "Updated to $DoneVer! Reloading MeshMaps..."
} finally {
    Pop-Location
}
