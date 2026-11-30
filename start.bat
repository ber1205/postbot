@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [PostBot] Node.js not found. Please install Node.js 22+ from https://nodejs.org/
  pause
  exit /b 1
)

if not exist "apps\control\data" mkdir "apps\control\data"

echo ======================================
echo  PostBot Local
echo  Console:   http://127.0.0.1:17890
echo  Extension: extension\build\chrome-mv3-prod
echo  Press Ctrl+C to stop
echo ======================================

start "" powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Start-Process 'http://127.0.0.1:17890'"

node "apps\control\src\main.ts"

echo [PostBot] control plane stopped.
pause
