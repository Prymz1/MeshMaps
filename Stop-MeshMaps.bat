@echo off
cd /d "%~dp0"
docker compose down
del /f /q "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\MeshMaps-Daemon.vbs" 2>nul
powershell -NoProfile -Command "$ps = @(Get-NetTCPConnection -LocalPort 8651 -ErrorAction SilentlyContinue | Where-Object { $_.OwningProcess -gt 4 } | Select-Object -ExpandProperty OwningProcess -Unique); foreach ($p in $ps) { taskkill.exe /F /T /PID $p 2>$null | Out-Null }; Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'meshmaps-daemon|mesh_talker' } | ForEach-Object { taskkill.exe /F /T /PID $_.ProcessId 2>$null | Out-Null }"
echo MeshMaps stopped cleanly.
