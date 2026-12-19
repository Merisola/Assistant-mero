@echo off
setlocal
rem Ultron CDP launcher - starts Google Chrome with remote debugging for the
rem Web Bridge (WEB_BRIDGE_CDP=true).
rem
rem Chrome 136+ ignores --remote-debugging-port on the default profile, so
rem this always uses a DEDICATED profile directory. Log in to the sites you
rem allowlist once inside this Chrome; the login persists in that profile.
rem
rem Optional overrides (set before running):
rem   ULTRON_CDP_PORT     default 9222
rem   ULTRON_CDP_PROFILE  default %LOCALAPPDATA%\Ultron\cdp-profile
rem   CHROME_PATH         full path to chrome.exe

if not defined ULTRON_CDP_PORT set "ULTRON_CDP_PORT=9222"
if not defined ULTRON_CDP_PROFILE set "ULTRON_CDP_PROFILE=%LOCALAPPDATA%\Ultron\cdp-profile"

if defined CHROME_PATH goto :have_chrome

set "CHROME="
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not defined CHROME if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "CHROME=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not defined CHROME if exist "%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe" set "CHROME=%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"
goto :check_chrome

:have_chrome
set "CHROME=%CHROME_PATH%"

:check_chrome
if not defined CHROME goto :no_chrome
if not exist "%CHROME%" goto :bad_chrome_path
goto :after_path_checks

:no_chrome
echo.
echo Google Chrome was not found.
echo Install Chrome, or set CHROME_PATH to your chrome.exe and run this again.
echo.
pause
exit /b 1

:bad_chrome_path
echo.
echo CHROME_PATH does not point to an existing file: %CHROME%
echo.
pause
exit /b 1

:after_path_checks
if not exist "%ULTRON_CDP_PROFILE%" mkdir "%ULTRON_CDP_PROFILE%" >nul 2>nul
if not exist "%ULTRON_CDP_PROFILE%" goto :no_profile

echo.
echo Ultron CDP Chrome
echo   profile : %ULTRON_CDP_PROFILE%
echo   debug   : http://127.0.0.1:%ULTRON_CDP_PORT%
echo.
echo Start the Web Bridge with WEB_BRIDGE_CDP=true (or set it in .env.local).
echo Sign in to your allowlisted sites once in this window; the login persists.
echo If Chrome was already open on this profile without the debug flag, close
echo that window and run this file again.
echo.

start "" "%CHROME%" --remote-debugging-port=%ULTRON_CDP_PORT% --remote-debugging-address=127.0.0.1 --user-data-dir="%ULTRON_CDP_PROFILE%" --no-first-run --no-default-browser-check
exit /b 0

:no_profile
echo.
echo Could not create profile folder: %ULTRON_CDP_PROFILE%
echo.
pause
exit /b 1
