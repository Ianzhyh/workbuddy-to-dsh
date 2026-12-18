@echo off
rem ===================================================================
rem  Check upstream updates for workbuddy-to-dsh.
rem  Pure ASCII on purpose: cmd.exe parses this file with the system ANSI
rem  code page BEFORE `chcp` takes effect. All Chinese output comes from
rem  the Node process, which is safe once the console is UTF-8.
rem ===================================================================
chcp 65001 >nul
title WorkBuddy Bridge - Update Check
cd /d "%~dp0"

echo.
echo   ========================================
echo      Checking upstream for updates...
echo   ========================================
echo.

rem ---------- locate a usable Node.js (same order as the launcher) ----------
set "NODE_EXE="
where node >nul 2>nul
if not errorlevel 1 set "NODE_EXE=node"
if not defined NODE_EXE if exist "E:\harness\resources\runtime\bin\node.exe" set "NODE_EXE=E:\harness\resources\runtime\bin\node.exe"
if not defined NODE_EXE if exist "E:\nodejs\node.exe" set "NODE_EXE=E:\nodejs\node.exe"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_EXE goto no_node

"%NODE_EXE%" tools\check-upstream.mjs
set "RC=%ERRORLEVEL%"

echo.
if "%RC%"=="0" goto up_to_date
if "%RC%"=="2" goto new_version
if "%RC%"=="1" goto check_error

:up_to_date
echo   [OK] Already up to date.
goto done

:new_version
echo   [!] New upstream commit found - see details above.
goto done

:check_error
echo   [X] Check failed - see message above.
goto done

:no_node
echo   [!] Node.js not found. Please install Node.js 18+ first.
echo.
echo       https://nodejs.org/
goto done

:done
echo.
pause
goto :eof
