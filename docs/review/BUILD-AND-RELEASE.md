# Review log — build and release

Volume 2 of 3. The index, the maps and the method note are in
[`../REVIEW.md`](../REVIEW.md).

This volume holds the passes about producing an artifact and about what can be claimed
of it: the packaged build re-verified after the security fixes, the full distributable
build, the 2026-12-09 re-audit of the desktop session, NSIS and the portable output, and
the independent final audit of the agent runtime download, archive validation and build
provenance.

The 2026-12-09 re-audit also carries one code finding (item 44) and two facts about the
machine rather than the artifact (items 40 and 43); it is filed here because NSIS and
the portable build are its subject.

## 2026-12-07: packaged build re-verified after the hardening

`release/win-unpacked` had not been rebuilt since 2026-11-29, so the security fixes
had never been exercised through the packaging path. Rebuilt and verified.

### 28. The packaged app appeared to exit silently — it was the shell, not the build

The first three launches of the new package exited with code 0, wrote no
`startup.log`, and produced no output at all. That is indistinguishable from a broken
build, and the obvious readings (missing root `package.json` in the asar, a stale
asar-integrity resource, a bad `main` entry) were all checked and all disproved: the
asar header contains a root `package.json`, its `main` is `dist/electron/main.cjs`,
`dist/electron/package.json` declares `{"type":"commonjs"}`, and the PE header and
version resource are well formed.

The cause was the environment of the shell doing the launching. Two variables were
left over from earlier steps in the same session:

- `ELECTRON_RUN_AS_NODE=1` — makes `electron.exe` behave as plain Node, so
  `require('electron')` yields no `app`. The dev-binary control run failed with
  `Cannot read properties of undefined (reading 'disableHardwareAcceleration')`,
  which is the fingerprint of exactly this.
- `NODE_EXTRA_CA_CERTS` pointing at a file that no longer loaded — OpenSSL warned
  and the packaged process exited before the first log line.

With both cleared, the same executable reports `SMOKE PASS`, `packaged true`, and
`backend host + web server + lifecycle started`. No code change was needed.

This is recorded because a silent exit with code 0 and no log is a genuinely
ambiguous signal, and the next person should check the environment before
suspecting the build. `VERIFICATION.md` now lists both variables and their
signatures.

### Verification added

- The packaged boot is part of the gate again: `LOOMA_VERIFY_RUN_PACKAGED=1` runs it,
  and it was run against the rebuilt package.
- The token flow was verified through the *packaged* renderer, not just the
  development one: serving `release/win-unpacked/resources/renderer` through the real
  `WebServer` shows the document contains no token, the renderer recovers it from the
  URL fragment, and `looma:app.info` answers 200 with a correct origin.

## 2026-12-07: full distributable build

`pnpm run dist` equivalent, run manually: icon → `vite build` → `build-main.mjs` →
`electron-builder --win`. Produced:

| Artifact | Size |
|---|---|
| `Looma Desk-0.5.0-x64.zip` | 147 MB, 185 entries |
| `Looma Desk-0.5.0-portable.exe` | 106 MB |
| `release/win-unpacked/` | 19 files, `app.asar` 1558 KB |

The zip was extracted to a clean directory and its `Looma Desk.exe` launched: it
reports `packaged true`, starts the backend from the extracted `app.asar`, and serves
the renderer from the extracted `resources/renderer`. The release-mode bundle gate
(`LOOMA_VERIFY_REQUIRE_DISTRIBUTABLES=1`) passes with both artifacts present.

NSIS was not built: electron-builder has to run the generated installer once to
extract the uninstaller, which needs an interactive desktop to answer the UAC prompt.
This is the documented reason NSIS is opt-in rather than the default.

### The portable build is produced but not verified to run

Two attempts to launch `Looma Desk-0.5.0-portable.exe` under this session stalled: 12
minutes and 90 seconds respectively, with no smoke report, no loopback listener, and
no child process. Both were terminated. The portable target wraps the app in an
extractor that unpacks to a temp directory and relaunches the real executable, and
that indirection did not complete without an interactive session.

So the artifact exists and passes the structural gate, but "it boots" is recorded as
**unverified** rather than claimed. Verifying it needs a real desktop login.

## 2026-12-09: re-audit — desktop session, NSIS, portable, and git

A second full audit two days after the previous one. The tree had moved on: 194 files
(cg. 183), 518 tests (cg. 499). Everything was re-verified rather than taken from the
report.

### 40. The "no interactive desktop" assumption was wrong

Earlier sessions recorded that the packaged app could not be booted because the
session had no interactive desktop, and that NSIS could not be built for the same
reason. Both were wrong, and the cost was real: the most important artifact went
unverified across two rounds.

The session is an interactive one — `[System.Environment]::UserInteractive` is true,
`explorer.exe` runs in session 1, and a WinForms window can be created and shown. The
confusion came from two environment variables that were set in the same shell during
earlier work and left behind:

- `ELECTRON_RUN_AS_NODE=1` makes `electron.exe` behave as plain Node, so the app dies
  with `Cannot read properties of undefined (reading 'disableHardwareAcceleration')`
  or simply exits 0 with no log.
- `NODE_EXTRA_CA_CERTS` pointing at a file that cannot load warns on stderr and can
  take the process down before the first log line.

With both cleared, the packaged `Looma Desk.exe` starts for real:
`MainWindowTitle = Looma Desk`, and its server answers `/api/health` with 200 on a
loopback port. That is the end-to-end proof that the packaged app works, which the
smoke-mode check alone never gave.

Screenshots were attempted and are not usable as evidence here: `CopyFromScreen`
captured a different foreground application than the target window, so the pixels do
not correspond to Looma Desk. Window creation and the HTTP probe are the evidence
used instead — both are machine-checkable and neither depends on what is focused.

### 41. NSIS builds, but only from an ASCII output path

`pnpm run dist:nsis` failed with `ERR_ELECTRON_BUILDER_CANNOT_EXECUTE`, exit code
`null`, against a **0.2 MB** `Looma Desk-0.5.0-x64.exe` where a 116 MB installer was
expected. electron-builder builds the installer by running it once to extract its
uninstaller, and that run failed.

Root cause: the checkout is under `D:\DSH工作区\`, a non-ASCII path. Redirecting only
the output directory to `C:\looma-release` produced a 116.4 MB installer in one
attempt, which then:

- installed silently (`installer /S /D=C:\looma-installed`, exit 0) with the full file
  tree deployed, and
- launched from its install location with a real window and a healthy backend.

The same non-ASCII cause explains the portable artifact (item 42). `docs/SIGNING.md`
now documents the worked recipe, and `verify-desktop-bundle.mjs` refuses an NSIS
artifact below 50 MB so a truncated stub cannot pass as an installer.

### 42. The portable build works from an ASCII path

The built `Looma Desk-0.5.0-portable.exe` showed a modal
**"NSIS Error — Error writing temporary file. Make sure your temp folder is valid."**
The message points at the temp folder, which is misleading: `%TEMP%` had 220 GB free
and accepted a 250 MB write. Copying the *same binary* to `C:\looma-portable-test`
and running it there exited 0, with no dialog.

Two side findings from chasing this:

- `%TEMP%` had accumulated **2653** `looma-*` directories from earlier test runs plus
  13 `ns*.tmp` files. They were not the cause, but they were cleaned.
- The portable target is a self-extractor, so like NSIS it executes the path it was
  written to. A non-ASCII path breaks it.

Recorded as an environment constraint in `docs/SIGNING.md` rather than a code defect:
nothing in `src/` can change how an NSIS stub handles a Unicode path.

### 43. `git` is absent but the repository state is readable

`git` is not on `PATH` in this session, which earlier rounds reported as "unknown".
`dulwich` (pure-Python) reads the repository directly:

- `HEAD` = `eff804ad7`, history is intact and follows conventional commits
  (`fix(security): …`, `refactor(host): …`, `docs: …`).
- Working tree: staged set empty, **one** unstaged modification —
  `src/host/serve.ts`, which is the shutdown hardening added in this session.
- No untracked files.

So the earlier "git state unknown" caveat is resolved: the tree is clean apart from
that one intended edit.

### 44. `src/host/serve.ts` shutdown could kill the process

`web-server.ts` and `secure-gateway.ts` both guard their request handler with
`.catch()`, but `serve.ts` called `void shutdown()` from its signal handlers with a
bare sequence:

```ts
if (gateway) await gateway.stop();
await server.stop();
host.close();
```

If any `stop()` threw, the remaining teardown was skipped and the rejection —
verified on both Node 24 and Node 26 — terminates the process with exit code 1, after
state was saved but before the database closed. Each step now has its own guard, and
the signal handlers carry `.catch()`. Typecheck and all 518 tests pass after the
change.

## 2026-12-13 — independent final audit (`codex`)

This pass re-read the store, runtime download and release gates end to end, then fixed
the three gaps ALEX named plus the POSIX-tar gap found in the previous review.

**pnpm/yarn global installs were not actually private.** `--prefix` is npm-only, so on a
pnpm or yarn machine the CLI went into that manager's per-user global store. The plan now
carries per-command environment: pnpm gets `PNPM_HOME=<runtime>/pnpm`, and install
also gets `--global-bin-dir=<runtime>/pnpm/bin`; yarn gets
`YARN_GLOBAL_FOLDER=<runtime>/yarn-global` and `YARN_PREFIX=<runtime>`. Real execution
found two details the plan alone would have missed: pnpm 10/11 refuses a command with
`ERR_PNPM_GLOBAL_BIN_DIR_NOT_IN_PATH` unless the bin directory is on PATH, and
`pnpm remove --global` rejects `--global-bin-dir`. The flag is therefore install-only.
The first implementation pointed install at `<runtime>/bin`; removal then fell back to
`PNPM_HOME/bin`, failed its PATH check, and left a stale shim. Both operations now use
`<runtime>/pnpm/bin`, while a per-call PATH prepend makes it visible. Yarn was verified
with a local tarball: the shim lands in `<runtime>/bin`. Uninstall removes a manager home
only when no package remains; yarn's shared `<runtime>/bin` is removed only when empty.
Global package operations now share one `global-package-tree` lock, not one lock per
package, because they write one tree.

**Archive validation now reasons about content, not just names.** `validateRuntimeEntries`
allows only relative symlinks that resolve inside the runtime root, and refuses absolute
or escaping symlinks, hardlinks, devices and unknown entry types; it rejects invalid
sizes, caps the summed uncompressed size at 1 GiB and the entry count at 200,000. The ZIP
reader reports type/size and supports only stored/deflated entries with bounded
inflation; it rejects ZIP64 and exotic methods. POSIX tar is parsed in-process (checksum,
GNU long names, pax, global pax) with a capped gzip expansion, so the extractor runs
only after the same validation for both formats. This closes the previous review finding
that the `tar -xzf` path never called `validateRuntimeEntries`, and rejects a global pax
header that would silently change every following entry's path or size.

**Build provenance is machine-checked.** `scripts/build-info.mjs` writes
`dist/build-info.json` with `schema`, product, version, commit, tree, dirty,
`statusHash` and `builtAt`. `build:main:release` passes `--require-clean`, so a dirty
tree cannot produce a release build. electron-builder puts the document inside the asar
and in `resources/`; `verify:release` requires a clean checkout, compares the commit
and tree with HEAD, and compares the zip's `resources/build-info.json` and
`resources/app.asar` byte-for-byte with the unpacked tree. Proving "these bytes came
from this tree" no longer depends on a person grepping `app.asar`.

Verification of this pass:

- `pnpm run verify`: **PASS**, exit 0 — compliance over **228 files / 15 dependencies /
  8 built-in agent catalog entries**, runtime, **698/698 tests**, five TypeScript
  projects and the icon gate.
- Targeted suites: `node --test tests/package-manager.test.ts tests/runtime.test.ts
  tests/build-info.test.ts` — **73/73 passed**, including real pnpm/yarn layout
  assertions, bounded cleanup, global pax rejection and the build-info document.
- `pnpm run verify:source`: **PASS** after these changes — the source gate plus
  `vite build`, `build:main` and the bundle gate.
- Packaging is performed only from the commit containing this section. The authoritative
  artifact hashes are `release/SHA256SUMS.txt`, regenerated from those bytes; they are
  not copied into this tracked document because rebuilding the same commit changes them.
  `pnpm run verify:release` is the acceptance gate and records the packaged
  `build-info.json` it checked.
