param(
    [string]$TargetTag = ""
)

$ErrorActionPreference = "Stop"
$env:Path = "$env:Path;C:\Program Files\Docker\Docker\resources\bin;C:\Program Files\Git\cmd"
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
    $tmp = "$ProgFile.tmp"
    [System.IO.File]::WriteAllText($tmp, $json, $Utf8NoBom)
    Move-Item -Path $tmp -Destination $ProgFile -Force
}

function Invoke-NativeChecked([string]$Exe, [string[]]$ArgList, [string]$FailMsg) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $out = & $Exe @ArgList 2>&1
        $code = $LASTEXITCODE
        if ($out) {
            ($out | Out-String).Trim() | Write-Host
        }
    } finally {
        $ErrorActionPreference = $prevEap
    }
    if ($code -ne 0) {
        $tail = if ($out) { (($out | Select-Object -Last 4) -join " | ") } else { "exit code $code" }
        throw "$FailMsg ($tail)"
    }
}

Write-Host ("[SELF-UPDATE] Starting self-update in " + $Root + " -> " + $(if ($TargetTag) { $TargetTag } else { "origin/main" }))
[System.IO.File]::WriteAllText($UpdLock, "1", $Utf8NoBom)
Push-Location $Root
try {
    Write-UpdateProgress "running" 1 "Fetching latest release & tags from GitHub..."
    Invoke-NativeChecked "git" @("fetch", "--tags", "--force", "origin") "git fetch failed"

    $OldReqHash = if (Test-Path "bridge\requirements.txt") { (Get-FileHash "bridge\requirements.txt" -Algorithm SHA256).Hash } else { "" }

    Write-UpdateProgress "running" 1 "Applying latest code from origin/main..."
    # Ensure we are on branch 'main' even if user was previously on a detached tag
    $curBranch = ((& git rev-parse --abbrev-ref HEAD 2>$null) -join "").Trim()
    if ($curBranch -eq "HEAD" -or [string]::IsNullOrWhiteSpace($curBranch)) {
        Invoke-NativeChecked "git" @("checkout", "-B", "main", "origin/main") "git checkout main failed"
    } else {
        Invoke-NativeChecked "git" @("pull", "--rebase", "--autostash", "origin", "main") "git pull --rebase failed"
    }

    if ((Test-Path "VERSION") -and (Test-Path "bridge")) {
        Copy-Item -Path "VERSION" -Destination "bridge\VERSION" -Force
    }

    $VenvPy = Join-Path $Root ".venv\Scripts\python.exe"
    $NewReqHash = if (Test-Path "bridge\requirements.txt") { (Get-FileHash "bridge\requirements.txt" -Algorithm SHA256).Hash } else { "" }
    if (($OldReqHash -ne $NewReqHash) -and (Test-Path $VenvPy)) {
        Write-UpdateProgress "running" 1 "Updating Python host dependencies..."
        Invoke-NativeChecked $VenvPy @("-m", "pip", "install", "-q", "-r", "bridge\requirements.txt") "pip install failed"
    }

    $NewVer = if (Test-Path "VERSION") { "v" + (((Get-Content "VERSION" -Raw) -join "").Trim().TrimStart("v")) } else { $TargetTag }
    Write-UpdateProgress "running" 2 "Rebuilding Docker containers for $NewVer (30-60s)..."

    Invoke-NativeChecked "docker" @("compose", "up", "-d", "--build", "--force-recreate", "meshmaps-ui", "meshmaps-bridge", "meshmaps-rf", "meshmaps-meshtastic-web") "docker compose up failed"

    $prevEap2 = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $UiInspect = ((& docker inspect -f "{{.State.StartedAt}}" meshmaps-ui 2>$null) -join "").Trim()
    $ErrorActionPreference = $prevEap2
    if ($UiInspect) {
        [System.IO.File]::WriteAllText($BootMarker, $UiInspect, $Utf8NoBom)
    }

    Write-UpdateProgress "running" 3 "Restarting Windows Host BLE bridge (:8651)..."
    $PortPids = @(Get-NetTCPConnection -LocalPort 8651 -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $_.OwningProcess -gt 4 } |
        Select-Object -ExpandProperty OwningProcess -Unique)
    foreach ($p in $PortPids) {
        Remove-Item $UpdLock -Force -ErrorAction SilentlyContinue; if ($p -ne $PID) { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue }
    }
} catch {
    Write-Host ("[SELF-UPDATE ERROR] " + $_.Exception.Message)
    Write-UpdateProgress "error" 2 ("Update failed: " + $_.Exception.Message)
    Remove-Item $UpdLock -Force -ErrorAction SilentlyContinue
    Pop-Location
    exit 1
}

Remove-Item $UpdLock -Force -ErrorAction SilentlyContinue

try {
    $VenvPy = Join-Path $Root ".venv\Scripts\python.exe"
    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Seconds 1
        $ok = $false
        try {
            $resp = Invoke-WebRequest -Uri "http://127.0.0.1:8651/api/status" -UseBasicParsing -TimeoutSec 2 -ErrorAction SilentlyContinue
            if ($resp -and $resp.StatusCode -eq 200) { $ok = $true }
        } catch {}
        if ($ok) { break }
        if ($i -eq 5 -and (Test-Path $VenvPy)) {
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
    $DoneVer = if (Test-Path "VERSION") { "v" + (((Get-Content "VERSION" -Raw) -join "").Trim().TrimStart("v")) } else { $TargetTag }
    Write-UpdateProgress "complete" 3 "Updated to $DoneVer! Reloading MeshMaps..."
    Write-Host "[SELF-UPDATE] Complete -> $DoneVer"
} finally {
    Pop-Location
}
