@echo off
rem =====================================================================
rem  WorkBuddy Bridge - system tray manager (ASCII only, on purpose)
rem
rem  Double-click: a tray icon appears (bottom-right of the taskbar).
rem    Double-click the icon : open / restore the console window
rem    Right-click the icon  : open console / live log / restart / stop / exit
rem  Minimizing the Chrome console window hides it into the tray.
rem  Closing this launcher window does NOT stop the tray icon.
rem =====================================================================
chcp 65001 >nul
cd /d "%~dp0"

set "NODE_EXE="
where node >nul 2>nul
if not errorlevel 1 set "NODE_EXE=node"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_EXE goto no_node

"%NODE_EXE%" tools\launch-tray.mjs >> "dashboard\tray.launch.log" 2>&1
if errorlevel 1 goto launch_failed
echo.
echo   Tray icon started. Look for it near the clock (bottom-right).
echo   Double-click it to open the console; right-click for the menu.
echo.
timeout /t 3 >nul
exit /b 0

:launch_failed
echo   [!] Failed to start the tray manager.
echo   See dashboard\tray.launch.log / dashboard\tray.log for details.
pause
exit /b 1

:no_node
echo   [!] Node.js not found.
echo.
echo       https://nodejs.org/
echo.
pause
exit /b 1
