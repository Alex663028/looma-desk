# Troubleshooting

> **Known launch status (0.8.1/0.8.2).** On the maintainer's Windows machine,
> double-clicking the installed app still does not reliably open a window —
> this is **not** fixed yet. The shipped
> `Start Looma Desk (compatibility).cmd` launcher (beside the executable)
> works. Since 0.8.1 every launch writes step-by-step tracing to
> `startup.log`, so where a double-click dies is now visible instead of
> silent; the sections below are how to read it.

> **Path note.** Every `release\win-unpacked\...` path below is *build output*: it
> appears only after `pnpm run dist:dir` on a machine with the Electron binary
> installed, and it is git-ignored. A checkout that ships only the installers has
> `release\Looma Desk-<version>-portable.exe` and `release\Looma Desk-<version>-x64.exe`
> instead — use those, or run `dist:dir` first.

## Confirmed cause on this machine: the Chromium sandbox cannot start

**Symptom:** a build that runs the sandbox dies at startup — the window never
appears, and Windows Event Viewer shows `0x80000003` (`STATUS_BREAKPOINT`).

**Cause:** Chromium cannot initialise its process sandbox on this machine. Verified
by elimination:

| Launched as | Result |
|---|---|
| `Looma Desk.exe` (sandboxed build) | exit `0x80000003`, no log written |
| `Looma Desk.exe --no-sandbox` | starts, window opens |
| `electron.exe --version` | exit `0x80000003` (not our code) |
| a 10-line minimal Electron app | exit `0x80000003` (not our code) |
| notepad.exe / mspaint.exe | start normally (the desktop is fine) |

**What the app does about it:** on Windows the renderer sandbox is off by
default (force it with `LOOMA_RENDERER_SANDBOX=1`); elsewhere it is on by
default, and only the observed
pre-paint `STATUS_BREAKPOINT` signature retires it — once, with a marker written to
the data folder, so later launches stay unsandboxed until the marker is removed or
`LOOMA_RENDERER_SANDBOX=1` forces it back on. A generic crash never triggers the
unsandboxed relaunch, and an explicit `LOOMA_RENDERER_SANDBOX=0` is always honoured.
See `docs/SECURITY.md` § Renderer sandbox.

**Manual escape hatch:** set `LOOMA_RENDERER_SANDBOX=0` before launching, or use the
compatibility launcher, which passes `--no-sandbox`:

```
release\win-unpacked\Start Looma Desk (compatibility).cmd
```

**Trade-off:** without the process sandbox the renderer is isolated only by
`contextIsolation`, no Node integration, no preload, and loopback HTTP. That is
weaker than the default. On a machine where the sandbox works, run the executable
directly instead.

## "npm not found" when installing an agent

**Symptom:** the store panel says 没有找到 npm、pnpm 或 yarn (no npm, pnpm or
yarn found), even though Node.js is installed.

**Cause:** the three usual shapes of a Node install do not all put npm on the
process PATH the application sees:

| How Node was installed | npm visible to the app? |
|---|---|
| MSI, default location | yes |
| MSI, custom drive root (for example `D:\`) | no |
| zip extracted to a drive root | no |
| nvm / volta / manual PATH edit | only if PATH was reloaded after it |

**Fix, in order:**

1. Wait for the app's own auto-detection: it probes the standard locations and any
   drive root that contains `node.exe`, so a portable install on `D:\` is found
   without any setup.
2. If it is still not found, open the store panel's 工具链位置 (toolchain location)
   card and enter the directory that holds `node.exe` (for example `D:\`). It is
   remembered beside the database and searched on every later launch.

**Verified on this machine:** Node 26.13.1 extracted to `D:\` (not on PATH) is
detected automatically, `catalog install claude-code` then installs
`@anthropic-ai/claude-code@2.1.332`.

## Double-clicking does nothing (general)


A desktop app that exits without a window is the worst failure mode, so it is now
instrumented. Work through this in order.

### 1. Run the diagnostic

```powershell
powershell -ExecutionPolicy Bypass -File scripts\diagnose-launch.ps1
```

It launches the packaged app, then reports the exit code, the startup log, and the
Windows application error event. Share its output.

### 2. Read the startup log

Every startup step is written to `startup.log` in the first writable of:

1. `%APPDATA%\looma-desk\startup.log`
2. `<folder containing the executable>\startup.log`
3. `%TEMP%\looma-desk\startup.log`

The last line names the step that failed.

| Last line | Meaning |
|---|---|
| *(no file at all)* | The process died before our code ran. The runtime or a security product is blocking it — not an application bug |
| `bootstrap entered` | Our main process started. The next step is the single-instance lock |
| `requesting instance lock` | The lock call did not return; something is blocking process creation |
| `waiting for app ready` | Chromium is initialising its window system |
| `services started` | The backend is up; the window is being created |
| `window created` | A window exists. If you cannot see it, it may be off-screen |

### 3. Decode the exit code

| Code | Name | Usually means |
|---|---|---|
| `0x80000003` | `STATUS_BREAKPOINT` | A Chromium `CHECK` failed — most often the sandbox |
| `0xC0000005` | `ACCESS_VIOLATION` | Graphics driver, or a corrupted runtime |
| `0xC0000135` | `DLL_NOT_FOUND` | A file is missing from the package |
| `0xC0000142` | `DLL_INIT_FAILED` | An incompatible DLL is being injected (security software, input method, overlay) |
| `0` | clean exit | The app quit itself; the startup log says why |

### 4. Try the compatibility switches

```powershell
& "release\win-unpacked\Looma Desk.exe" --no-sandbox
& "release\win-unpacked\Looma Desk.exe" --disable-gpu
& "release\win-unpacked\Looma Desk.exe" --no-sandbox --disable-gpu --disable-software-rasterizer
```

Hardware acceleration is already off by default (set `LOOMA_ENABLE_GPU=1` to turn it
back on). If `--no-sandbox` is what makes it start, the sandbox cannot initialise on
that machine — usually an over-eager security product or a locked-down account; the
app records that once and retires the sandbox for later launches.

### 5. Use the browser instead

The desktop shell is a convenience; the application itself is a local web app. This
path needs no Chromium sandbox and always works:

```powershell
pnpm start
```

Then open <http://127.0.0.1:4310>. Everything except the tray and the native window
is available, including remote phone access (`pnpm start:remote`).

---

## "Windows protected your PC"

This is **SmartScreen**, and it is expected for any unsigned executable. It is not a
virus warning — it means Windows has no reputation data for this file.

### Why it appears

Windows marks files that came from the internet with a **Mark of the Web**. SmartScreen
then refuses to run them silently until someone with a code-signing certificate vouches
for them. A locally built and locally run copy normally has no such mark; an extracted
zip or a downloaded file does.

Check:

```powershell
Get-Item "release\win-unpacked\Looma Desk.exe" -Stream Zone.Identifier -ErrorAction SilentlyContinue
```

If that prints anything, the file carries the mark.

### Immediate workaround

```powershell
Unblock-File "release\win-unpacked\Looma Desk.exe"
```

Or: right-click the file → Properties → tick **Unblock** → OK. The same works for the
zip before extracting it, which is why extracting with Explorer's *Extract All* is
better than a third-party tool that preserves the mark.

### The real fix

**Code-sign the build.** A signature makes the installer verify its publisher and
makes it tamper-evident, and it satisfies enterprise policy that refuses unsigned
binaries. [SIGNING.md](SIGNING.md) covers the routes that work today.

One expectation to set correctly: a **brand-new** certificate does not make
SmartScreen disappear on day one. Reputation accrues per certificate as it is
downloaded, so the warning fades over time rather than instantly — which is why
this project publishes `SHA256SUMS.txt` with every release. Checking the hash
proves the file is the one that was built, independently of any signature and
without waiting for reputation.

---

## The window opens but is blank

1. Check the startup log for `services started` — if it is missing, the backend failed
   and the window is showing an error page.
2. Open <http://127.0.0.1:4310> directly: if that renders, the shell loaded but the
   window's URL is wrong.
3. If the UI is blank everywhere, the renderer bundle is missing from the package:
   `pnpm run verify:bundle` checks this.

## The app is already running

Only one instance may run, because two processes writing the same SQLite file is a
data hazard. The second launch now says so instead of exiting silently.

```powershell
Get-Process -Name "Looma Desk" | Stop-Process -Force
```

## Data location

| Platform | Path |
|---|---|
| Windows | `%APPDATA%\looma-desk\data\state.sqlite` |

If that folder is not writable, the app substitutes a writable one and tells you in
the UI — the startup log records which one it chose. Your data is never silently
written somewhere unexpected.

## Reporting a problem

Include:

1. The diagnostic script output.
2. The full `startup.log`.
3. Whether `pnpm start` (browser mode) works — this separates shell problems from
   application problems.
