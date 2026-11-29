@echo off
rem Starts the bridge in the background on Windows. Settings come from the environment (README.md).
rem Log: aibridge.log and aibridge.err.log in the repository folder.
cd /d "%~dp0.."
powershell -NoProfile -Command "$port = if ($env:BRIDGE_PORTS) { [int]($env:BRIDGE_PORTS -split ',')[0] } else { 7788 }; if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { Write-Host \"Something already listens on $port.\"; exit 0 }; Start-Process node -ArgumentList 'src/server.ts' -WorkingDirectory '%~dp0..' -WindowStyle Hidden -RedirectStandardOutput '%~dp0..\aibridge.log' -RedirectStandardError '%~dp0..\aibridge.err.log'; Write-Host \"aibridge started on $port.\""
