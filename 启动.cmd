@echo off
rem ===================================================================
rem  WorkBuddy Bridge - one-click launcher (silent background + tray).
rem
rem  Starts the console silently (no black window left behind), launches
rem  the system tray icon and opens the console in the browser once.
rem  Everything keeps running in the background after this window closes.
rem
rem  Pure ASCII on purpose: cmd.exe parses this file with the system ANSI
rem  code page BEFORE `chcp` takes effect. All Chinese output comes from
rem  the Node process (tools\tray-start.mjs), safe once UTF-8 is set.
rem ===================================================================
chcp 65001 >nul
title WorkBuddy Bridge
cd /d "%~dp0"

set "NODE_EXE="
where node >nul 2>nul
if not errorlevel 1 set "NODE_EXE=node"
if not defined NODE_EXE if exist "E://harness//resources//runtime//bin//node.exe" set "NODE_EXE=E://harness//resources//runtime//bin//node.exe"
if not defined NODE_EXE if exist "E://nodejs//node.exe" set "NODE_EXE=E://nodejs//node.exe"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_EXE goto no_node

"%NODE_EXE%" tools\tray-start.mjs
if errorlevel 1 goto failed

rem keep the friendly message visible for a few seconds, then close
timeout /t 4 /nobreak >nul
goto :eof

:failed
echo.
echo   Startup failed. See the messages above and dashboard\server.err.log.
echo.
pause
exit /b 1

:no_node
echo.
echo   [!] Node.js not found.
echo.
echo   Please install Node.js 18+ first:
echo       https://nodejs.org/
echo.
echo   Then double-click this file again.
echo.
pause
exit /b 1
