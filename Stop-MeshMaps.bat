@echo off
cd /d "%~dp0"
docker compose down
del /f /q "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\MeshMaps-Daemon.vbs" 2>nul
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'meshmaps-daemon|MeshMaps\\bridge\\mesh_talker' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
echo MeshMaps stopped cleanly.