$ErrorActionPreference = "SilentlyContinue"
$createdNew = $false
try {
    $mutex = New-Object System.Threading.Mutex($true, "Local\MeshMapsHostDaemonV5", [ref]$createdNew)
} catch [System.Threading.AbandonedMutexException] {
    $createdNew = $true
}
if (-not $createdNew) { exit 0 }

$env:Path = "$env:Path;C:\Program Files\Docker\Docker\resources\bin"
$root = Split-Path -Parent $PSScriptRoot
$venvPy = Join-Path $root ".venv\Scripts\python.exe"
$bridgePy = Join-Path $root "bridge\mesh_talker.py"
$dataUi = Join-Path $root "data\ui"
$bootMarker = Join-Path $dataUi ".last_opened_boot"
$daemonLog = Join-Path $dataUi "host_ble_daemon.log"
$envFile = Join-Path $root ".env"

$lastBridgeContainerStart = ""
$unresponsiveCount = 0

function Get-MeshMapsPort {
    if (Test-Path $envFile) {
        $m = Select-String -Path $envFile -Pattern '^MESHMAPS_PORT=(\d+)' | Select-Object -First 1
        if ($m) { return $m.Matches[0].Groups[1].Value }
    }
    return "8513"
}

function Stop-HostBridgeProcesses {
    Get-CimInstance Win32_Process | Where-Object {
        $_.CommandLine -match 'MeshMaps\\bridge\\mesh_talker\.py'
    } | ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }
}

function Start-HostBridgeProcess {
    Stop-HostBridgeProcesses
    Start-Sleep -Milliseconds 600
    $env:PYTHONIOENCODING = "utf-8"
    $env:MESHMAPS_DATA_DIR = $dataUi
    $env:MESHMAPS_BRIDGE_PORT = "8651"
    $env:MESHMAPS_BIND_HOST = "0.0.0.0"
    [IO.File]::WriteAllText((Join-Path $dataUi '.windows_host_ble'), '1')
    $env:MESHMAPS_RUNTIME = "windows-host-ble"
    Start-Process -FilePath $venvPy -ArgumentList "-u `"$bridgePy`"" -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput $daemonLog -RedirectStandardError "$daemonLog.err" | Out-Null
    Start-Sleep -Seconds 2
}

function Test-BridgeHttpHealth {
    $code = curl.exe -s -o NUL -w "%{http_code}" -m 4 "http://127.0.0.1:8651/api/status"
    return ($code -eq "200")
}

while ($true) {
    [GC]::KeepAlive($mutex)

    $uiInsp = docker inspect -f "{{.State.Running}}|{{.State.StartedAt}}" meshmaps-ui 2>$null
    $brInsp = docker inspect -f "{{.State.Running}}|{{.State.StartedAt}}" meshmaps-bridge 2>$null

    $uiRunning = ($uiInsp -match '^true\|(.+)$')
    $uiStartedAt = if ($uiRunning) { $Matches[1].Trim() } else { "" }

    $brRunning = ($brInsp -match '^true\|(.+)$')
    $brStartedAt = if ($brRunning) { $Matches[1].Trim() } else { "" }

    if ($uiRunning -and $brRunning -and (Test-Path $venvPy)) {
        # If user restarted meshmaps-bridge in Docker Desktop, restart the Windows :8651 bridge too!
        if ($lastBridgeContainerStart -and ($brStartedAt -ne $lastBridgeContainerStart)) {
            Start-HostBridgeProcess
            $unresponsiveCount = 0
        }
        $lastBridgeContainerStart = $brStartedAt

        # Real HTTP /api/status health check (catches both crashed and deadlocked processes)
        if (Test-BridgeHttpHealth) {
            $unresponsiveCount = 0
        } else {
            $anyProc = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'MeshMaps\\bridge\\mesh_talker\.py' }
            if (-not $anyProc) {
                Start-HostBridgeProcess
                $unresponsiveCount = 0
            } else {
                $unresponsiveCount++
                if ($unresponsiveCount -ge 4) {
                    Start-HostBridgeProcess
                    $unresponsiveCount = 0
                }
            }
        }

        # Auto-open browser once per meshmaps-ui container boot
        $lastBoot = if (Test-Path $bootMarker) { (Get-Content $bootMarker -Raw).Trim() } else { "" }
        if ($uiStartedAt -and ($uiStartedAt -ne $lastBoot)) {
            $uiPort = Get-MeshMapsPort
            $url = "http://127.0.0.1:$uiPort/"
            $code = curl.exe -s -o NUL -w "%{http_code}" -m 2 $url
            if ($code -eq "200") {
                [IO.File]::WriteAllText($bootMarker, $uiStartedAt)
                Start-Process $url
            }
        }
    } else {
        # Stopping meshmaps-ui or meshmaps-bridge in Docker Desktop stops the Windows host bridge cleanly
        Stop-HostBridgeProcesses
        $unresponsiveCount = 0
        if (-not $brRunning) { $lastBridgeContainerStart = "" }
    }

    Start-Sleep -Seconds 3
}