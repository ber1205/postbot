@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

set "PORT=17892"
if not "%STREAMX_PORT%"=="" set "PORT=%STREAMX_PORT%"
set "URL=http://127.0.0.1:%PORT%"

rem --- If StreamX is already running, just open the local page ---
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri '%URL%/local/health' -TimeoutSec 2; if ($r.StatusCode -eq 200) { exit 0 } } catch {}; exit 1"
if not errorlevel 1 goto :already_running

where node >nul 2>nul
if errorlevel 1 goto :no_runtime

if not exist "apps\agent\src\main.js" goto :missing_files

echo ======================================
echo  StreamX 本机助手
echo  本机页面: %URL%
echo  控制台:   https://streamx.cc.cd/console/
echo  按 Ctrl+C 停止
echo ======================================

rem --- Open the local page only after health check responds ---
start "" powershell -NoProfile -WindowStyle Hidden -Command "for ($i = 0; $i -lt 60; $i++) { try { $r = Invoke-WebRequest -UseBasicParsing -Uri '%URL%/local/health' -TimeoutSec 1; if ($r.StatusCode -eq 200) { break } } catch {}; Start-Sleep -Milliseconds 500 }; Start-Process '%URL%'"

node "apps\agent\src\main.js"
set "CODE=%ERRORLEVEL%"

echo.
echo [StreamX] 本机助手已退出（代码 %CODE%）。
if not "%CODE%"=="0" (
  echo [StreamX] 如果启动失败，请关闭其他 StreamX 程序窗口后重新运行 start.bat。
)
pause
exit /b %CODE%

:already_running
echo ======================================
echo  StreamX 本机助手已在运行
echo  正在打开本机页面: %URL%
echo ======================================
start "" "%URL%"
timeout /t 2 >nul
exit /b 0

:no_runtime
echo [StreamX] 未检测到运行环境。
echo 请先安装 Node.js 20 或以上版本：https://nodejs.org/ ，或使用离线完整包。
pause
exit /b 1

:missing_files
echo [StreamX] 程序文件不完整。
echo 请将压缩包完整解压到普通目录后重新运行 start.bat。
pause
exit /b 1
