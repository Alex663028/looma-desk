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
REM Two inherited variables break an Electron launch and produce no useful error:
REM   ELECTRON_RUN_AS_NODE=1          -> the exe runs as plain Node, so no window
REM   NODE_EXTRA_CA_CERTS=<missing>   -> OpenSSL can exit before the first log line
REM Both are common leftovers from other toolchains, so they are cleared here.
set "ELECTRON_RUN_AS_NODE="
set "NODE_EXTRA_CA_CERTS="
set "EXE=%~dp0Looma Desk.exe"
if not exist "%EXE%" (
  echo Could not find "Looma Desk.exe" next to this launcher.
  pause
  exit /b 1
)
echo Starting Looma Desk in compatibility mode ^(no Chromium sandbox^)...
start "" "%EXE%" --no-sandbox %*
exit /b 0
