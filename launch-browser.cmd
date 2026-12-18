@echo off
REM Launches Chromium with the Browser MCP extension loaded, using a separate
REM profile so your normal browsing is untouched.
REM
REM Usage:  launch-browser.cmd [url]

setlocal
set "CHROME=%LOCALAPPDATA%\Chromium\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=%ProgramFiles%\Chromium\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not exist "%CHROME%" set "CHROME=%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" (
  echo Could not find Chromium, Chrome or Edge.
  exit /b 1
)

set "EXT=%~dp0extension"
set "PROFILE=%~dp0.run\profile"

if not exist "%PROFILE%" mkdir "%PROFILE%"

echo Launching: %CHROME%
echo Extension : %EXT%
echo Profile   : %PROFILE%
echo.

start "" "%CHROME%" ^
  --user-data-dir="%PROFILE%" ^
  --load-extension="%EXT%" ^
  --disable-extensions-except="%EXT%" ^
  --no-first-run ^
  --no-default-browser-check ^
  --disable-features=Translate ^
  %*

endlocal
