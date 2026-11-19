@echo off
chcp 65001 >nul 2>nul
setlocal EnableExtensions DisableDelayedExpansion
cd /d "%~dp0"

rem Prefer the node.exe on PATH. Use the npm.cmd from the same directory
rem so npm runs with the Node.js installation that passed the version check.
set "NODE_EXE="
set "NODE_DIR="
set "NPM_CMD="

where node.exe >nul 2>nul
if errorlevel 1 goto :try_fnm

for /f "delims=" %%I in ('where node.exe 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%I"
if not defined NODE_EXE goto :try_fnm

"%NODE_EXE%" -e "const v=process.versions.node.split('.').map(Number);process.exit(v[0]>22||(v[0]==22&&(v[1]>23||(v[1]==23&&v[2]>=2)))?0:1)" >nul 2>nul
if errorlevel 1 goto :try_fnm

for %%I in ("%NODE_EXE%") do set "NODE_DIR=%%~dpI"
set "NPM_CMD=%NODE_DIR%npm.cmd"
if exist "%NPM_CMD%" goto :node_ready
if defined CLOTHO_START_BAT_FNM goto :npm_missing
where fnm.exe >nul 2>nul
if errorlevel 1 goto :npm_missing
goto :try_fnm

:node_ready

if defined CLOTHO_START_BAT_FNM echo [start.bat] Using fnm Node.js: "%NODE_EXE%"
goto :run

:try_fnm
if defined CLOTHO_START_BAT_FNM goto :no_compatible_node
where fnm.exe >nul 2>nul
if errorlevel 1 goto :no_compatible_node

echo [start.bat] No compatible Node.js on PATH. Checking the fnm default version...
fnm exec --using=default node -e "const v=process.versions.node.split('.').map(Number);process.exit(v[0]>22||(v[0]==22&&(v[1]>23||(v[1]==23&&v[2]>=2)))?0:1)" >nul 2>nul
if errorlevel 1 goto :fnm_not_ready

set "CLOTHO_START_BAT_FNM=1"
fnm exec --using=default cmd /d /c call "%~f0"
if errorlevel 1 goto :fnm_child_failed
exit /b 0

:run

if exist "node_modules\ws\package.json" goto :start_app

echo [start.bat] First run: installing dependencies...
call "%NPM_CMD%" install
if errorlevel 1 goto :install_failed

:start_app
call "%NPM_CMD%" start
if errorlevel 1 goto :start_failed
exit /b 0

:install_failed
echo.
echo [start.bat] Dependency install failed. Check your network and try again.
goto :fail

:start_failed
echo.
echo [start.bat] bot-clotho exited with an error. See the messages above.
goto :fail

:npm_missing
echo.
echo [start.bat] npm.cmd was not found next to node.exe:
echo     "%NODE_EXE%"
echo Reinstall Node.js so npm is included, or fix PATH.
goto :fail

:no_compatible_node
echo.
echo [start.bat] Node.js 22.23.2 or newer was not found.
echo This script does not install Node.js.
echo Install Node.js, or make node.exe and npm.cmd from the same
echo installation available on PATH, then double-click start.bat again.
echo If you use fnm, set a default version once in a terminal:
echo     fnm list
echo     fnm default VERSION
echo Use an installed version that is 22.23.2 or newer.
goto :fail

:fnm_not_ready
echo.
echo [start.bat] fnm was found, but its default version is missing or older than 22.23.2.
echo The script does not install Node.js or change your fnm default.
echo Run these commands once in a terminal:
echo     fnm list
echo     fnm default VERSION
echo Use an installed version that is 22.23.2 or newer, then double-click start.bat again.
goto :fail

:fnm_child_failed
echo.
echo [start.bat] Startup failed. See the messages above.
pause
exit /b 1

:fail
if defined CLOTHO_START_BAT_FNM exit /b 1
echo.
echo [start.bat] Startup failed. See the messages above.
pause
exit /b 1
