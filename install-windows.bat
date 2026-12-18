@echo off
rem Audition MCP - installer for Windows. Double-click this file.
rem
rem What it does:
rem   1. copies the server to %USERPROFILE%\.audition-mcp\app
rem   2. copies the small bridge panel into your Adobe extensions folder and allows
rem      unsigned Adobe extensions for your user (Adobe's "PlayerDebugMode" flag)
rem   3. asks whether to add the server to Claude Desktop and to the ChatGPT desktop app

setlocal
cd /d "%~dp0"
set "EXT_ID=com.auditionmcp.bridge"

echo.
echo Audition MCP - install
echo.

where node >nul 2>nul
if errorlevel 1 goto :nonode

node -e "process.exit(parseInt(process.versions.node, 10) >= 18 ? 0 : 1)"
if errorlevel 1 goto :nonode

node server\audition-mcp.mjs install --ask
set "STATUS=%errorlevel%"
goto :done

:nonode
echo Node.js (18 or newer) was not found, so only the Audition panel is installed now.
echo.
set "DEST=%APPDATA%\Adobe\CEP\extensions"
if not exist "%DEST%" mkdir "%DEST%"
if exist "%DEST%\%EXT_ID%" rmdir /s /q "%DEST%\%EXT_ID%"
xcopy /e /i /y /q "cep\%EXT_ID%" "%DEST%\%EXT_ID%" >nul
set "STATUS=%errorlevel%"
for %%v in (9 10 11 12 13 14 15 16) do reg add "HKCU\Software\Adobe\CSXS.%%v" /v PlayerDebugMode /t REG_SZ /d 1 /f >nul
echo 1. Copied the bridge panel to %DEST%\%EXT_ID%
echo 2. Allowed unsigned Adobe extensions for this user
echo.
echo Claude Desktop: open the file audition-mcp.mcpb in this folder - Claude brings its own Node.js.
echo ChatGPT desktop app: install Node.js from https://nodejs.org and run this installer again.
echo.
echo Then quit and reopen Adobe Audition.

:done
echo.
pause
exit /b %STATUS%
