@echo off
REM Starts the Browser MCP bridge in its own window.
REM
REM This does NOT open a browser. It only listens on 127.0.0.1:8765 for the
REM extension you already installed in your own browser (Edge, Chrome, Chromium,
REM Brave...) to connect to.
REM
REM Usage:  start-bridge.cmd [--port 8765] [--rotate-token] [--verbose]

setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found on PATH. Install Node 20 or newer.
  pause
  exit /b 1
)

if not exist ".run" mkdir ".run"

if exist ".run\token.txt" (
  echo Reusing the existing pairing token in .run\token.txt
  echo   If your extension says "invalid token", run: start-bridge.cmd --rotate-token
) else (
  echo No token yet - a new one will be generated and saved to .run\token.txt
)

echo.
echo Starting Browser MCP bridge. It does not launch or control any browser itself;
echo your browser's extension connects to it.
echo.

node "server\bridge-standalone.js" %*

echo.
echo Bridge stopped.
pause
