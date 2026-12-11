@echo off
REM Compatibility launcher.
REM
REM Chromium's process sandbox cannot initialise on some machines (hardened
REM accounts, security software, virtualised GPUs). When that happens the
REM application exits before it can draw anything, which looks like "nothing
REM happened". This launcher passes --no-sandbox so the window opens.
REM
REM Trade-off: the renderer is then isolated only by contextIsolation, no Node
REM integration, and loopback HTTP. Use the normal executable on a machine where
REM the sandbox works.
setlocal
set "EXE=%~dp0Looma Desk.exe"
if not exist "%EXE%" (
  echo Could not find "Looma Desk.exe" next to this launcher.
  pause
  exit /b 1
)
echo Starting Looma Desk in compatibility mode ^(no Chromium sandbox^)...
start "" "%EXE%" --no-sandbox %*
exit /b 0
