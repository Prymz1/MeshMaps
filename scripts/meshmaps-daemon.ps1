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
New-Item -ItemType Directory -Path $dataUi -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $dataUi ".windows_host_ble"), "1")

$bootMarker = Join-Path $dataUi ".last_opened_boot"
$daemonLog = Join-Path $dataUi "host_ble_daemon.log"
$envFile = Join-Path $root ".env"
$unresponsiveCount = 0

function Get-MeshMapsPort {
    if (Test-Path $envFile) {
        $m = Select-String -Path $envFile -Pattern '^MESHMAPS_PORT=(\d+)' | Select-Object -First 1
        if ($m) { return $m.Matches[0].Groups[1].Value }
    }
    return "8513"
}

function Stop-HostBridgeProcesses {
    $portPids = @(Get-NetTCPConnection -LocalPort 8651 -ErrorAction SilentlyContinue | Where-Object { $_.OwningProcess -gt 4 } | Select-Object -ExpandProperty OwningProcess -Unique)
    foreach ($p in $portPids) {
        # safe Stop-Process only: /PID $p 2>$null | Out-Null
        Stop-Process -Id $p -Force -ErrorAction SilentlyContinue
    }
    Get-CimInstance Win32_Process | Where-Object {
        $_.CommandLine -match 'mesh_talker\.py'
    } | ForEach-Object {
        # safe Stop-Process only: /PID $_.ProcessId 2>$null | Out-Null
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }
}

function Start-HostBridgeProcess {
    Stop-HostBridgeProcesses
    Start-Sleep -Milliseconds 800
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
    $code = curl.exe -s -o NUL -w "%{http_code}" -m 12 "http://127.0.0.1:8651/api/status"
    return ($code -eq "200")
}

while ($true) {
    [GC]::KeepAlive($mutex)
    $updLock = Join-Path $dataUi ".updating_lock"
    if (Test-Path $updLock) {
        $ageMin = ((Get-Date) - (Get-Item $updLock).LastWriteTime).TotalMinutes
        if ($ageMin -lt 10) {
            Start-Sleep -Seconds 3
            continue
        }
        Remove-Item $updLock -Force -ErrorAction SilentlyContinue
    }
    $uiInsp = docker inspect -f "{{.State.Running}}|{{.State.StartedAt}}" meshmaps-ui 2>$null
    $uiRunning = ($uiInsp -match '^true\|(.+)$')
    $uiStartedAt = if ($uiRunning) { $Matches[1].Trim() } else { "" }

    if ($uiRunning -and (Test-Path $venvPy)) {
        [IO.File]::WriteAllText((Join-Path $dataUi '.windows_host_ble'), '1')
        $portOwners = @(Get-NetTCPConnection -LocalPort 8651 -State Listen -ErrorAction SilentlyContinue)
        if ($portOwners.Count -eq 0) {
            Start-HostBridgeProcess
            $unresponsiveCount = 0
        } elseif (Test-BridgeHttpHealth) {
            $unresponsiveCount = 0
        } else {
            $unresponsiveCount++
            if ($unresponsiveCount -ge 6) {
                Start-HostBridgeProcess
                $unresponsiveCount = 0
            }
        }

        $lastBoot = if (Test-Path $bootMarker) { (Get-Content $bootMarker -Raw).Trim() } else { "" }
        if ($uiStartedAt -and ($uiStartedAt -ne $lastBoot) -and (Test-BridgeHttpHealth)) {
            $uiPort = Get-MeshMapsPort
            $url = "http://127.0.0.1:$uiPort/"
            $code = curl.exe -s -o NUL -w "%{http_code}" -m 3 $url
            if ($code -eq "200") {
                [IO.File]::WriteAllText($bootMarker, $uiStartedAt)
                Start-Process $url
            }
        }
    } elseif (-not $uiRunning) {
        Stop-HostBridgeProcesses
        $unresponsiveCount = 0
    }
    Start-Sleep -Seconds 4
}
