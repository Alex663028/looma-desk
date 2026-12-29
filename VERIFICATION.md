# Verification evidence

Runtime for the current pass (0.8.2): the 0.7.x/0.8.x releases were built and
published by the GitHub Actions release workflow on windows-latest; the
gate numbers re-measured for this entry ran on Linux with Node v24.22.1,
pnpm 11.22.0, TypeScript 5.9, React 19.3.1, Vite 7.3.8, Electron 45.4.1
(bundled Node 24.22.3). Earlier passes name the Node version they ran on.

> **How to read this file.** Every row is a command that was actually run, and the
> numbers are copied from its output. A row is only true of the tree it was run
> against. If a command's output disagrees with this file, the command wins — re-run it.
>
> Source verification deliberately does **not** inspect `release/`. Artifact checks run
> after packaging and use `--require-distributables` (or
> `LOOMA_VERIFY_REQUIRE_DISTRIBUTABLES=1`). Checksum generation/checking is also a
> post-build step, not part of `pnpm run verify`.

## 2026-12-28/29 — audit fixes, fuses, single sidebar, Hermes seed (0.7.6–0.8.2)

| Version | What shipped |
|---|---|
| 0.7.6 | 2026-12-28 security-audit fixes (sandbox workdirs, updater re-verify, MCP HTTP hardening, write-named approval); looma-node 0.1.1 |
| 0.7.7–0.7.9 | Windows renderer sandbox off by default, wide conversation pane, simulated-human test fixes, manual update check always reports |
| 0.7.10 | Electron `RunAsNode`/`NODE_OPTIONS`/inspect fuses off |
| 0.7.11 | Update discovery via the github.com `releases/latest` redirect, API as fallback |
| 0.8.0 | Single-sidebar shell (navigation + conversation list in one sidebar) |
| 0.8.1 | Fuses verified in the shipped exe, NSIS install-directory page, launch tracing in `startup.log` |
| 0.8.2 | Tab bar no longer scrolls the page body on re-render; first launch seeds one unbound Hermes agent; Hermes Agent catalog entry (manual, MIT) |

- **0.8.2 gate, re-measured on this tree** (Linux, Node v24.22.1,
  `ELECTRON_SKIP_BINARY_DOWNLOAD=1`, full `pnpm run verify`): **PASS** —
  compliance 427 files, quality gate 432 files / 0 recorded debt, golden
  journey PASS (first run now starts with the seeded Hermes), **1252 tests:
  1245 passing, 0 failed, 7 skipped** (Windows-only paths), coverage
  **95.19% lines / 84.70% branches / 91.86% functions** against the 85/75/80
  thresholds, five typechecks, icon PASS. The packaged-Electron runtime
  probe is SKIP under `ELECTRON_SKIP_BINARY_DOWNLOAD=1`.
- **Seed behaviour is test-pinned:** first launch creates exactly one
  unbound Hermes (offline mock, no model faked), deleting it never
  resurrects it (schema v8 `host_settings` marker), and an existing roster
  is left alone. The compliance gate still bans the upstream studio
  identifiers; only the bare word was released for Nous Research's
  unrelated MIT project (see `docs/COMMERCIAL.md`).
- **Not verified — honest launch status:** on the maintainer's Windows
  machine, double-clicking the installed app still does not reliably open a
  window as of 0.8.1/0.8.2. The shipped compatibility launcher works, and
  `startup.log` launch tracing (0.8.1) shows where a double-click dies, but
  no fix is claimed. The 0.8.0 sidebar and the seeded Hermes have not had a
  human click-through on that machine yet, and no Hermes CLI install /
  `hermes setup` round-trip has been exercised — the catalog entry is
  detection-only by design. Installers remain **unsigned**.

## 2026-12-27 — remote nodes, in-client updates, conversation restyle (0.7.0–0.7.5, published)

Six releases in one day, each driven by real-device use and each gated by a
full `pnpm run verify` before tagging. Test totals are the verify run's own
counts for that version:

| Version | Commit | What shipped | Verify tests |
|---|---|---|---|
| 0.7.0 | `8fd398c` | looma-node daemon (`node/`), packaging, add-node wizard | 1133 |
| 0.7.1 | `0820dd7` | add-node probe fix; in-client updates (check → download → SHA-256 verify → confirmed install) | 1150 |
| 0.7.2 | `fce1559` | full-pane conversation layout, single-agent conversations | 1151 |
| 0.7.3 | `a610b31` | update traffic through Chromium's network stack (system proxy), retry, classified errors, manual-download fallback | 1162 |
| 0.7.4 | `ae96469` | agent-style conversation window | 1163 |
| 0.7.5 | `d3ccc4a` | left-rail app menu replaces the native menu bar | 1185 (1181 passing, 0 failed, 4 skipped) |

- Re-measured on this tree (Linux, Node v24.22.1,
  `ELECTRON_SKIP_BINARY_DOWNLOAD=1`): 1185 tests, 1178 passing, 0 failed,
  7 skipped (Windows-only paths). Coverage over `src/**` excluding
  `src/renderer/**`: **94.95% lines / 84.49% branches / 91.68% functions**
  against the 85/75/80 thresholds. The thresholds used to live only in
  `test:coverage`, which nothing ran; `verify` now runs the suite once with
  those flags, so the release workflow enforces them. The looma-node
  packaging dry run (`scripts/verify-looma-node.mjs`: deterministic
  18,685-byte tarball, exact file list, no live config) is in the same chain.
- **Real hardware (Le Max2, Alpine aarch64):** looma-node 0.1.0 installed and
  running; after a DHCP address move (`.200` → `.201`, static binding set on
  the router) the node answered `401` unauthenticated over Wi-Fi and was
  added in looma 0.7.1 as an enabled, online node with `system.status`
  listed. That closes the add-node loop on hardware.
- **Found on the real machine, fixed same day:** the 0.7.1 update check
  failed with `fetch failed` because Node's fetch ignores the system proxy
  (fixed in 0.7.3; 0.7.3 itself had to be installed manually once); the
  add-node wizard probe was excluded from the local API the renderer uses
  (fixed in 0.7.1).
- **Not verified — do not read the table above as covering these:** no agent
  has yet been created, authorized for the node, and observed calling its
  tools; the node's `files`/`schedule`/`ha` tool groups have not been
  enabled or exercised on the Le Max2; the 0.7.4 conversation visuals and
  the 0.7.5 hamburger menu have not had a human click-through on the
  reference Windows machine; in-client updating end-to-end from 0.7.3
  onward (check → download → verify → install on the real machine) is
  unconfirmed; 48-hour node stability has not been observed.
- **Signing:** every published 0.7.x installer is **unsigned**. The SignPath
  route is prepared in-repo but not applied for/approved and no signing
  secrets are configured, so the workflow records `unsigned`. See
  `docs/SIGNING.md` for the routes and the release checklist.

## 2026-12-22 — plugin/MCP trust-boundary pass (0.6.0, unreleased)

- `pnpm run verify` on Linux (Node 24.22.1, pnpm 11.22.0,
  `ELECTRON_SKIP_BINARY_DOWNLOAD=1`): **PASS** — 1105 tests, 1098 passing,
  0 failed, 7 skipped (Windows-only paths), five typechecks, compliance scan
  382 files, quality gate 385 files with 0 recorded debt, docs lint 17 docs /
  12 security claims. CI run #33 on commit `725865b` (ubuntu, macos, verify,
  package) also passed; the review-fix commit after it re-ran the same local
  gate.
- Version is 0.6.0 in `package.json` and `APP_VERSION` because MCP default-deny
  is a breaking behaviour change; no 0.6.0 tag or GitHub Release exists yet,
  and the published release remains v0.5.5 (`4366379`).

## 2026-12-22 — release pass 0.5.5: release metadata cleanup, artifact-name fix, tag publish

- `electron-builder.yml` sets `publish: null` and `nsis.differentialPackage: false`;
  packaging no longer writes a mismatched `latest.yml` or a stray `*.blockmap`.
  `clean:release` removes stale copies and `verify-desktop-bundle.mjs` rejects them.
  A temporary NSIS build to an ASCII output directory produced only the installer,
  `win-unpacked` and `builder-debug.yml`.
- The update check normalises GitHub's dotted asset names, so a live query from 0.5.4
  returned the direct `v0.5.5` installer URL (`Looma.Desk-0.5.5-x64.exe`); a query at
  0.5.5 returned `null` (no self-notification).
- Version bumped to 0.5.5 in `package.json` and `APP_VERSION`; README, SIGNING,
  TROUBLESHOOTING, the release workflow comment, `diagnose-launch.ps1` and DELIVERY
  follow. The repo was made public before this pass.
- Node v26.13.1 on Windows: 1071 tests pass, five `tsc --noEmit` projects pass,
  compliance (366 files), doc-lint, quality gate (371 files, 0 recorded debt) and
  golden journey pass. Keyless `smoke-model-live`, `smoke-remote-live` and
  `smoke-mobile-live` all pass.
- Release workflow run `51043790084` succeeded on tag `v0.5.5` (commit `4366379`) and
  published `Looma Desk 0.5.5` at 2026-12-22T11:25:44Z with five assets:
  `Looma.Desk-0.5.5-x64.exe` (110,951,804 bytes), `Looma.Desk-0.5.5-x64.zip`
  (153,871,139), `Looma.Desk-0.5.5-portable.exe` (110,800,856), `SHA256SUMS.txt`
  (278) and `sbom.cdx.json` (135,928). The attached checksum file lists the three
  distributables under their local names.
- CI run `51043773368` on the same commit: `verify` (including CDP and packaged
  runtime checks), `package` and `cross-platform (ubuntu-latest)` passed;
  `cross-platform (macos-latest)` never received a runner and was cancelled by the
  service after 15 minutes with no steps executed. A follow-up docs commit `7b5613d`
  (CI run `51047086850`) passed all four jobs, including both cross-platform runners.

## 2026-12-21 — optimization and release pass 0.5.4: module split, version bump, clean rebuild

- Five oversized modules were split along their existing seams without changing
  public exports, wire formats or behaviour:
  - `src/shell/main.ts` 770 → 541 lines, plus `main-markers.ts` (99), `main-integrations.ts`
    (93) and `update-prompt.ts` (78);
  - `src/host/app-host.ts` 892 → 606 lines, plus `host-config.ts` (100), `host-tools.ts`
    (110), `host-pricing.ts` (57), `host-bootstrap.ts` (77) and `host-tasks.ts` (72);
  - `src/core/conversation/group-engine.ts` 802 → 416 lines, plus `group-settings.ts` (143)
    and `group-round.ts` (381);
  - `src/renderer/panels/ModelsPanel.tsx` 756 → 124 lines, plus `panels/models/`
    (`ProvidersCard.tsx` 220, `RateWindowsCard.tsx` 48, `AddProviderForm.tsx` 385,
    `BindingsCard.tsx` 92, `model-types.ts` 68);
  - `src/renderer/panels/GroupPanel.tsx` 738 → 370 lines, plus `panels/group/`
    (`GroupListCard.tsx` 116, `GroupSettingsForm.tsx` 129, `GroupTimeline.tsx` 153,
    `GroupComposer.tsx` 177).
  Tests that anchored on `main.ts` markers, app-host re-exports, group-engine exports and
  the renderer i18n suite keep passing unchanged.
- Version bumped to 0.5.4 in `package.json` and `APP_VERSION`; README, SIGNING,
  TROUBLESHOOTING, the `release.yml` tag comment and `diagnose-launch.ps1` follow.
  Counts refreshed: 212 source files, 82 test files, 1069 tests, 365 compliance files.
- Environment note for this host: Chromium's sandbox cannot initialise under the agent
  shell (Electron exits with STATUS_BREAKPOINT unless `--no-sandbox` is set) and child
  processes could not write to `%TEMP%`/AppData, so smoke and CDP probes were run with
  `--no-sandbox` / `ELECTRON_DISABLE_SANDBOX=1`; the CDP probe also used a workspace temp
  directory. These are host constraints, not product behaviour. For packaging, the
  electron-builder `directories.output` was redirected to ASCII `C:/looma-release` per
  the recipe in `docs/SIGNING.md` (with a temporary `pnpm` shim on PATH so the builder
  could query the dependency tree), then the output was copied into `release/`.

| Check | Command | Result |
|---|---|---|
| Compliance | `node scripts/compliance-check.mjs` | **PASS** — 365 files scanned, 15 declared dependencies, 8 built-in agent catalog entries |
| Docs lint | `node scripts/doc-lint.mjs` | **PASS** — 16 markdown files, 8 links, 13 code paths, 11 security claims |
| Quality gate (full tree) | `node scripts/quality-gate.mjs --all --no-typecheck` | **PASS** — 370 files scanned, 0 with recorded debt, compliance scan 367 files |
| Golden journey | `node scripts/golden-journey.mjs` | **PASS** |
| Runtime | `node scripts/verify-runtime.mjs` | **PASS** — host Node v26.12.1 with `node:sqlite`, packaged Electron 45.4.1 (Node 24.22.3) |
| Icon | `node scripts/verify-icon.mjs` | **PASS** — 512x512 PNG, ICO with 7 sizes |
| Behaviour suite | `pnpm run verify` (`node --test tests/*.test.ts`) | **PASS — 1069 tests, 1069 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo**, ~80.5 s |
| Coverage | `pnpm run test:coverage` | **PASS** — all files 95.04% lines / 84.73% branches / 92.09% functions (thresholds 85/75/80) |
| Typechecks | five `tsc --noEmit` projects (`base`, `renderer`, `desktop`, `electron`, `node`) | **PASS** — all exit 0 |
| Source gate | `pnpm run verify` | **PASS** — exit 0 |
| Compiled bundles | `pnpm run verify:bundle` | **PASS** — main bundle 1524 KB, renderer 5 chunks 485 KB |
| Hidden renderer CDP (dev) | `node scripts/verify-renderer-cdp.mjs` | **PASS** — 11 rail items, navigation 会话→设置, health ok, authenticated invoke ok, 0 console errors, 2591 ms |
| Hidden renderer CDP (packaged) | `node scripts/verify-renderer-cdp.mjs --exe "release/win-unpacked/Looma Desk.exe"` | **PASS** — 11 rail items, navigation 会话→设置, health ok, authenticated invoke ok, 0 console errors, 3355 ms |
| Release build | `clean:release`, `build:icon`, `build:ui`, `build:main:release`, `electron-builder --win nsis zip portable --publish never --config eb-ascii.yml` from clean commit `72243b2` | **PASS** — `Looma Desk-0.5.4-x64.exe` 116 MB, `Looma Desk-0.5.4-portable.exe` 106 MB, `Looma Desk-0.5.4-x64.zip` 147 MB |
| Release provenance | `LOOMA_RELEASE_TAG=v0.5.4 node scripts/verify-release.mjs` | **PASS** — version/tag match, clean checkout, build-info matches HEAD with `dirty: false`, zip `app.asar` byte-identical to the unpacked tree, bundle and checksum gates pass |
| Checksums | `node scripts/checksum-release.mjs --require-all` → `node scripts/verify-checksums.mjs` | **PASS** — LF/no-BOM manifest, all 3 hashes match (13/13 checks) |
| Packaged boot, unpacked tree | `LOOMA_SMOKE=1` `release/win-unpacked/Looma Desk.exe --no-sandbox` | **PASS** — `SMOKE PASS`, exit 0 |
| Packaged boot, extracted ZIP | `tar -xf release/Looma Desk-0.5.4-x64.zip` outside `release/`, `LOOMA_SMOKE=1` | **PASS** — `SMOKE PASS`, exit 0, renderer served from the extracted `resources/renderer` |
| Packaged boot, portable exe | portable exe copied to ASCII `C:\looma-release`, `LOOMA_SMOKE=1`, `LOOMA_SMOKE_REPORT` | **PASS** — `SMOKE PASS`, exit 0; note direct execution from the non-ASCII workspace path silently fails, matching the documented stub-path limitation |
| Packaged boot, silent NSIS install | `Looma Desk-0.5.4-x64.exe /S /D=<dir>`, then installed `Looma Desk.exe` with `LOOMA_SMOKE=1` | **PASS** — installer exit 0, `SMOKE PASS`, exit 0 |
| Keyless live checks | `pnpm run verify:live` | **PASS** — model, remote/TLS and phone-protocol smokes all pass |

The final commit containing this section was rebuilt with the same steps and re-checked
with `verify:release`, `verify:checksums` and the packaged CDP probe; the annotated tag
`v0.5.4` points at that commit. Artifacts remain unsigned per the owner's instruction.

## 2026-12-20 — release pass 0.5.3: encoding repair, version bump, release rebuild, GitHub push

## 2026-12-20 — release pass 0.5.3: encoding repair, version bump, release rebuild, GitHub push

- The audit-repair commit had added a UTF-8 BOM to `.github/workflows/ci.yml` and
  `.github/workflows/release.yml` and left mojibake in two files (the `→` arrow in
  `release.yml`, three em dashes in `tests/credentials.test.ts`); all are repaired.
  `scripts/unblock-build.ps1` keeps its BOM because Windows PowerShell 5.1 needs it.
- Version bumped to 0.5.3 in `package.json` and `APP_VERSION`; release references in
  README, DELIVERY, SIGNING, TROUBLESHOOTING, `release.yml` and `diagnose-launch.ps1`
  follow. DELIVERY counts refreshed (196 source files, 81 test files, 1057 tests,
  343 compliance files).
- Source and tags pushed to the private GitHub repository `Alex663028/looma-desk`;
  release artifacts stay local (unsigned, not uploaded as a GitHub Release).
- The first CI runs on the new remote exposed three environment assumptions that local
  runs had hidden, each fixed and re-verified by CI:
  - six installer tests failed because GitHub's Windows runner exports
    `npm_config_prefix=C:\npm\prefix` and the tests constructed `AgentInstaller`
    without an `env`, so the preview line legitimately gained `--prefix=...`; those
    tests now pass `env: {}` (hermetic; 127/127 locally with the variable injected);
  - `verify:icon` ran before `build:icon` on a fresh checkout (`build/` is gitignored),
    so the Icon step now follows Build in `.github/workflows/ci.yml`;
  - the `package` job failed because Electron 45 downloads its binary lazily on first
    `require()` and electron-builder expects `node_modules/electron/dist` to exist; the
    four `dist*` scripts now run electron's idempotent `install.js` after `clean:release`.
  - the Release workflow built all three artifacts but electron-builder then attempted
    its own implicit publish on the tag and failed without `GH_TOKEN`; the four `dist*`
    scripts now pass `--publish never`, leaving publishing to the workflow's own
    `softprops/action-gh-release` step.
  - the Release workflow's hidden-renderer CDP step timed out once on the runner
    (`renderer evaluate timed out` right after navigation); the probe now retries the
    health and authenticated-invoke evaluations once, allows 12 s per evaluation and
    defaults to a 45 s overall timeout.
- CI (`verify`, `package`, `cross-platform` on ubuntu-latest and macos-latest) and the
  Release workflow both pass on the `v0.5.3` tag commit. The Release workflow published
  the GitHub Release `Looma Desk 0.5.3` with the three unsigned artifacts,
  `SHA256SUMS.txt` and `sbom.cdx.json`.

| Check | Command | Result |
|---|---|---|
| Behaviour suite | `pnpm test` | **PASS — 1057 tests, 1057 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo**, 3.7 s |
| Coverage | `pnpm run test:coverage` | **PASS** — all files 95.01% lines / 84.61% branches / 92.25% functions (thresholds 85/75/80) |
| Compliance | `node scripts/compliance-check.mjs` | **PASS** — 343 files scanned, 15 declared dependencies, 8 built-in agent catalog entries |
| Docs lint | `node scripts/doc-lint.mjs` | **PASS** — 16 markdown files, 8 links, 13 code paths, 11 security claims |
| Quality gate (full tree) | `node scripts/quality-gate.mjs --all` | **PASS** — 348 files scanned, 0 with recorded debt, compliance scan 345 files, five typechecks |
| Golden journey | `node scripts/golden-journey.mjs` | **PASS** |
| Hidden renderer CDP | `pnpm run verify:cdp` | **PASS** — 11 rail items, navigation 会话→设置, 0 console errors, 1224 ms |
| Source gate | `pnpm run verify` | **PASS** — exit 0 |
| Release rebuild + provenance | `pnpm run dist:release`, `node scripts/checksum-release.mjs --require-all`, `LOOMA_RELEASE_TAG=v0.5.3 node scripts/verify-release.mjs`, `node scripts/verify-checksums.mjs`, `node scripts/verify-desktop-bundle.mjs --require-distributables` | **PASS** — rebuilt from the clean commit containing this section; `build-info.json` matches HEAD with `dirty: false`; checksums and bundle gate pass |

## 2026-12-20 — repair pass: credentials, budget routes, wiring, reliability and UI gate

- Per-provider credential isolation: the add form uses a fresh draft ref, the host refuses a
  shared ref, and legacy shared refs are detached on restore (ambiguous secrets re-entered).
- Remote pairing hardening: the QR is now a scannable `/m#offer=…` URL; the phone verifies
  the QR-supplied server key/fingerprint/origin, persists its WebCrypto key and session in
  IndexedDB, and refreshes no longer become a new device.
- Budget preflight reserves worst-case primary/fallback/retry attempts; unknown plugin or
  fallback pricing fails closed under `maxCost`; failed attempts attach spend for accounting.
- Skills now have host bind/unbind/enable/remove channels, persist bindings, pass group scope,
  and are injected on the next real round. Agent CRUD/import-export and group policy/context
  update are exposed through the host and UI.
- MCP tools are advertised to the model, executed through a bounded tool loop, and blocked
  after side effects from silently failing over. Task dispatch→run, in-flight replay,
  webhook busy/idempotency, trigger restore slots, session refs, restore idempotency,
  audit target bounds, install-script env scrubbing and git fsmonitor overrides are fixed.
- Export wording/filename now states it is not a restorable backup; HTML/CDP and CI action
  pins/pnpm version alignment are updated. Release artifact files were not republished by
  this source repair pass.

| Check | Command | Result |
|---|---|---|
| Behaviour suite | `pnpm test` | **PASS — 1057 tests, 1057 passed** (includes new `tests/repairs.test.ts`) |
| Coverage | `pnpm run test:coverage` | **PASS** — all files 95.01% lines / 84.58% branches / 92.25% functions |
| Quality gate | `pnpm run quality:all` | **PASS** — 348 files, 0 debt, compliance 345, docs 16 |
| Source gate | `pnpm run verify` | **PASS** |
| Hidden renderer CDP | `pnpm run verify:cdp` | **PASS** — 11 rail items, navigation 会话→设置, 0 console errors |
| Bundle | `pnpm run verify:bundle` | **PASS** — rebuilt renderer/main bundles |

## 2026-12-20 — polish pass: central HostError classification, zero quality debt, channel tests (0.5.2)

- `HostError` moved to `src/host/host-error.ts` and added to `isKnownRequestError`, so
  every HTTP surface classifies it as a generic 400 without each surface passing its own
  `isRequestError` predicate. `app-host.ts` re-exports the class so existing imports keep
  working; `web-server.ts` and `secure-gateway.ts` no longer special-case it.
- All 16 recorded long-line entries across 14 files were wrapped, and the ratchet
  baseline (`docs/quality/ratchet-baseline.json`) now records zero debt.
- New tests cover previously untested paths: `tests/trigger-scheduler.test.ts` (missing
  group, failed/busy round, tick overlap and guard release, persist failure, timer
  start/stop and tick-error reporting), `tests/agents-channels.test.ts` (catalog
  preflight/plan/install/update/remove confirmation gates; runtime status/install/remove
  with and without a runtime manager), a task-channel test in `tests/tasks.test.ts`, and
  `HostError` classification tests in `tests/error-format.test.ts` and
  `tests/app-host.test.ts`.
- Version bumped to 0.5.2 in `package.json` and `APP_VERSION`; the annotated tag
  `v0.5.2` points at the clean commit that contains this section.

| Check | Command | Result |
|---|---|---|
| Compliance | `node scripts/compliance-check.mjs` | **PASS** — 339 files scanned, 15 declared dependencies, 8 built-in agent catalog entries |
| Docs lint | `node scripts/doc-lint.mjs` | **PASS** — 16 markdown files, 8 links, 13 code paths, 11 security claims |
| Quality gate (full tree) | `node scripts/quality-gate.mjs --all` | **PASS** — 344 files scanned, 0 with recorded debt, compliance scan 341 files, five typechecks |
| Golden journey | `node scripts/golden-journey.mjs` | **PASS** — agents 2, groups 1, replies 2, messages 3, tokensIn 47, schema `looma-desk/backup@1`, 256 ms |
| Runtime | `node scripts/verify-runtime.mjs` | **PASS** — host Node v24.18.0 with `node:sqlite`, packaged Electron 45.4.1 (Node 24.22.3) |
| Icon | `node scripts/verify-icon.mjs` | **PASS** — 512x512 PNG, ICO with 7 sizes |
| Isolated behaviour suite | `node --test tests/*.test.ts` | **PASS — 1046 tests, 1046 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo**, 3.8 s |
| Coverage | `node --test --experimental-test-coverage` with thresholds 85/75/80 | **PASS** — all files 95.91% lines / 85.39% branches / 93.03% functions; `trigger-scheduler.ts` 100/94.59/100, `handlers/tasks.ts` 100/84.48/100, `handlers/agents.ts` 100/89.13/100 |
| Typechecks | five `tsc --noEmit` projects (`base`, `renderer`, `desktop`, `electron`, `node`) | **PASS** — all exit 0 |
| Compiled bundles | `pnpm run verify:source` (Vite renderer, main bundle, `verify-desktop-bundle.mjs`) | **PASS** — main bundle 1478 KB, renderer 5 chunks 465 KB, build info written for the clean tree |
| Release build | `pnpm run dist:release` from the clean release commit | **PASS** — `Looma Desk-0.5.2-portable.exe` (106 MB), `Looma Desk-0.5.2-x64.exe` NSIS (116 MB), `Looma Desk-0.5.2-x64.zip` (147 MB), `.blockmap` |
| Release provenance | `node scripts/verify-release.mjs` with `LOOMA_RELEASE_TAG=v0.5.2` | **PASS** — version/tag match, build-info matches HEAD with a clean tree, zip `app.asar` byte-identical to the packaged tree |
| Packaged boot, from the extracted ZIP | `Looma Desk-0.5.2-x64.zip` unzipped outside the repo, `Looma Desk.exe` with `LOOMA_SMOKE=1` | **PASS** — `SMOKE PASS`, exit 0, host + web server started, renderer served from `resources/renderer` |
| Checksums | `node scripts/checksum-release.mjs --require-all` → `node scripts/verify-checksums.mjs` | **PASS** — LF/no-BOM manifest, all 3 hashes match |

The artifacts remain unsigned; per the owner's instruction for this pass, code signing
is out of scope. Authoritative digests live in `release/SHA256SUMS.txt`, not here.

## 2026-12-20 — versioning and locale-portability pass: release 0.5.1

Two problems blocked a trustworthy release and were fixed at the source rather than
worked around:

- **The release named one version and shipped another.** `package.json` said `0.5.0`,
  the local tag `v0.5.0` pointed at `c6f2f8d`, and HEAD was 89 commits ahead, so the
  artifacts built from HEAD were labelled 0.5.0 while containing code the tag had never
  seen. The old tag is left where it is (rewriting a tag is not a repair); the version is
  now `0.5.1` and the release tag is created only at the final commit, after the last
  build. Runtime code no longer spells its own version: `src/contracts/domain.ts` exports
  `APP_VERSION`, used by `AppHost`, the headless `serve.ts` and the MCP client, while the
  desktop shell keeps reading `app.getVersion()` from Electron. `tests/build-info.test.ts`
  asserts `APP_VERSION === package.json.version`, so a release cannot answer "which
  version is this?" two ways again.
- **The MCP test suite was not locale-safe on Windows.** `tests/mcp.test.ts` builds a real
  `.cmd` shim that re-launches `process.execPath`. `cmd.exe` reads a batch file in the
  console OEM code page, so on a machine whose Node install path contains non-ASCII
  characters (an install directory with Chinese characters, code page 936 here) the UTF-8
  path is mangled and the server exits with `系统找不到指定的路径`. The shim now starts
  with `chcp 65001 >nul`.
  The case passes 17/17 on Node v26.12.1 from the non-ASCII path and 17/17 on Node v24
  from `C:\nvm4w\nodejs\node.exe`; the fix is in the test, not in what it exercises.

The rest of this section is the full gate run for the 0.5.1 tree, followed by the
packaging and boot checks performed after it.

| Check | Command | Result |
|---|---|---|
| Compliance | `node scripts/compliance-check.mjs` | **PASS** — 336 files scanned, 15 declared dependencies, 8 built-in agent catalog entries |
| Docs lint | `node scripts/doc-lint.mjs` | **PASS** — 16 markdown files, 8 links, 13 code paths, 11 security claims |
| Quality gate (full tree) | `node scripts/quality-gate.mjs --all` | **PASS** — 341 files scanned, 14 with recorded debt, compliance scan 338 files, five typechecks |
| Golden journey | `node scripts/golden-journey.mjs` | **PASS** — agents 2, groups 1, replies 2, messages 3, tokensIn 47, schema `looma-desk/backup@1`, 99 ms |
| Runtime | `node scripts/verify-runtime.mjs` | **PASS** — host Node v26.12.1 with `node:sqlite`, packaged Electron 45.4.1 (Node 24.22.3) |
| Locale-safe MCP shim | `node --test tests/mcp.test.ts` under Node v26.12.1 from a non-ASCII path, and under Node v24 from an ASCII path | **PASS** — 17/17 in both runs (previously 16 pass / 1 fail) |
| Isolated behaviour suite | `node --test tests/*.test.ts` | **PASS — 1033 tests, 1033 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo**, 3.0 s |
| Typechecks | five `tsc --noEmit` projects (`base`, `renderer`, `desktop`, `electron`, `node`) | **PASS** — all exit 0 |
| Compiled bundles | `pnpm run verify:source` (Vite renderer, main bundle, `verify-desktop-bundle.mjs`) | **PASS** — main bundle 1478 KB, renderer 5 chunks 465 KB, build info written for the clean tree |
| Release build | `pnpm run dist:release` from the clean release commit | **PASS** — `Looma Desk-0.5.1-portable.exe` (106 MB), `Looma Desk-0.5.1-x64.exe` NSIS (116 MB), `Looma Desk-0.5.1-x64.zip` (147 MB), `.blockmap` |
| Release provenance | `node scripts/verify-release.mjs` with `LOOMA_RELEASE_TAG=v0.5.1` | **PASS** — version/tag match, build-info matches HEAD with a clean tree, zip `app.asar` byte-identical to the packaged tree, all 46 gate checks passed |
| Packaged boot, from the extracted ZIP | `Looma Desk-0.5.1-x64.zip` unzipped outside the repo, `Looma Desk.exe` with `LOOMA_SMOKE=1` | **PASS** — `SMOKE PASS`, exit 0, `packaged true`, host + web server started, renderer served from `resources/renderer`, remote gateway off |
| Checksums | `node scripts/checksum-release.mjs --require-all` → `node scripts/verify-checksums.mjs --require-distributables` | **PASS** — LF/no-BOM manifest, all 3 hashes match |

The artifacts remain unsigned; per the owner's instruction for this pass, code signing
is out of scope. Authoritative digests live in `release/SHA256SUMS.txt`, not here.

## 2026-12-20 — defect pass: payload validation, group turn policy, trigger flag

A code-defect pass hardened the boundary between IPC payloads and the domain layer and
fixed five logic defects:

- `groupCreate` dropped `turnPolicy`, `budget`, `contextWindow` and `recentLimit`, so a
  request for a `host` policy silently ran as `round-robin`. The handler now forwards
  them, and `createGroup` defaults an unset `hostAgentId` to the first member before
  `assertPolicy` runs instead of rejecting it.
- `triggerUpdate` stored a non-boolean `enabled` (for example `"no"`) and the scheduler
  still treated the trigger as enabled; `trigger-store.update` now rejects anything that
  is not a boolean, and `checkInterval` rejects non-numbers.
- `groupSubmit` / `groupRunRound` reject a missing `eventId` or a non-string `body`
  instead of collapsing every message onto one idempotency key.
- `probeProvider` measures latency with `client.clock()` instead of `Date.now()`, so a
  frozen clock reports 0 ms.
- Host handlers validate payload fields through `src/host/handlers/fields.ts`
  (`ChannelPayloadError`, HTTP 400 with the field name) instead of trusting `as` casts;
  domain inputs (`registry`, credential stores, `AgentRoster.create`,
  `WorktreeManager.create`, `parseSkillDocument`) reject wrong types with their own
  error classes; `web-server.readJson` rejects non-object bodies with 400.

`tests/input-validation.test.ts` adds 20 regression cases.

| Check | Command | Result |
|---|---|---|
| Compliance | `node scripts/compliance-check.mjs` | **PASS** — 336 files scanned, 15 declared dependencies, 8 built-in agent catalog entries |
| Docs lint | `node scripts/doc-lint.mjs` | **PASS** — 16 markdown files, 8 links, 13 code paths, 11 security claims |
| Quality gate (full tree) | `node scripts/quality-gate.mjs --all` | **PASS** — 341 files scanned, 14 with recorded debt, compliance scan 338 files, five typechecks |
| Golden journey | `node scripts/golden-journey.mjs` | **PASS** — agents 2, groups 1, replies 2, messages 3, tokensIn 47, schema `looma-desk/backup@1`, 239 ms |
| Runtime | `node scripts/verify-runtime.mjs` | **PASS** — host Node v24.18.0 with `node:sqlite`, packaged Electron 45.4.1 (Node 24.22.3) |
| Icon | `node scripts/verify-icon.mjs` | **PASS** — 512x512 PNG, ICO with 7 sizes |
| Isolated behaviour suite | `node --test tests/*.test.ts` | **PASS — 1032 tests, 1032 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo**, 3.7 s |
| Typechecks | five `tsc --noEmit` projects (`base`, `renderer`, `desktop`, `electron`, `node`) | **PASS** — all exit 0 |
| Compiled bundles | `node scripts/verify-desktop-bundle.mjs --require-distributables` | **PASS** — main bundle 1477 KB, renderer 5 chunks 465 KB, bundle gate 26/26 |
| Release provenance | `node scripts/verify-release.mjs` | **PASS** — build-info matches HEAD, zip/portable/NSIS present, `app.asar` byte-identical to the unpacked tree |
| Checksums | `node scripts/checksum-release.mjs --require-all` → `node scripts/verify-checksums.mjs` | **PASS** — LF/no-BOM manifest, all 3 hashes match |

## 2026-12-20 — repair pass: lock timer, counts, residue cleanup, release rebuild

This pass re-verified the tree on Node v24.18.0 (the project requires Node 24+; under
Node 22 several timeout tests that rely on unref'd deadlines are cancelled by the runner
before the timer fires, so the suite was run on 24). Changes:

- `PackageLock` kept its wait timer `unref()`'d, so a queued caller could be left with
  no referenced handle and never observe `LockTimeoutError`. The timer now stays
  referenced and is cleared on hand-over and on timeout; a child-process regression
  test in `tests/agent-preflight.test.ts` reproduces the old failure.
- Local residue from the delivery archive (`data/credentials.key`, `data/state.sqlite`,
  `.smoke/`, `.cache/`) was removed; all of it was already git-ignored.
- Measured counts in `DELIVERY.md` / `README.md` were refreshed.
- `release/` was rebuilt from the clean commit containing this section, and
  `release/SHA256SUMS.txt` was regenerated from those bytes.

| Check | Command | Result |
|---|---|---|
| Compliance | `node scripts/compliance-check.mjs` | **PASS** — 334 files scanned, 15 declared dependencies, 8 built-in agent catalog entries |
| Docs lint | `node scripts/doc-lint.mjs` | **PASS** — 16 markdown files, 8 links, 13 code paths, 11 security claims |
| Quality gate (full tree) | `node scripts/quality-gate.mjs --all --no-typecheck` | **PASS** — 339 files scanned, 14 with recorded debt, compliance scan 336 files |
| Golden journey | `node scripts/golden-journey.mjs` | **PASS** — agents 2, groups 1, replies 2, messages 3, tokensIn 47, schema `looma-desk/backup@1`, 266 ms |
| Runtime | `node scripts/verify-runtime.mjs` | **PASS** — host Node v24.18.0 with `node:sqlite`, packaged Electron 45.4.1 (Node 24.22.3) |
| Icon | `node scripts/verify-icon.mjs` | **PASS** — 512x512 PNG, ICO with 7 sizes |
| Isolated behaviour suite | `node --test tests/*.test.ts` | **PASS — 1012 tests, 1012 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo**, 3.8 s |
| Typechecks | five `tsc --noEmit` projects (`base`, `renderer`, `desktop`, `electron`, `node`) | **PASS** — all exit 0 |
| Compiled bundles | `node scripts/verify-desktop-bundle.mjs --require-distributables` | **PASS** — main bundle 1468 KB, renderer 5 chunks 465 KB, bundle gate 26/26 |
| Release provenance | `node scripts/verify-release.mjs` | **PASS** — build-info matches HEAD, zip/portable/NSIS present, `app.asar` byte-identical to the unpacked tree |
| Checksums | `node scripts/checksum-release.mjs --require-all` → `node scripts/verify-checksums.mjs` | **PASS** — LF/no-BOM manifest, all 3 hashes match |

## 2026-12-15 — Orca follow-up: quality ratchet, hidden CDP check, golden journey (`Claude`)

This pass completes the three Orca borrow points left open by the re-review: a
changed-file quality gate with a debt ratchet, a hidden-renderer CDP check wired
into CI, and a golden end-to-end journey. Details are in
`docs/review/CODE-DEFECTS.md`. The source-gate rows below were run directly with
Node v26.12.1 because pnpm is not on this shell's PATH. Packaging files were not
changed and release artifacts were not rebuilt for this source-only follow-up;
the hashes in `release/SHA256SUMS.txt` still describe the 2026-12-14 build.

| Check | Command | Result |
|---|---|---|
| Compliance | `node scripts/compliance-check.mjs` | **PASS** — 268 files scanned, 15 declared dependencies attested, 8 built-in agent catalog entries |
| Quality gate (full tree) | `node scripts/quality-gate.mjs --all --no-typecheck` | **PASS** — 269 files scanned, 30 files with recorded baseline debt, no file exceeds its recorded debt, compliance scan 266 files |
| Golden journey | `node scripts/golden-journey.mjs` | **PASS**, exit 0 — 11/11 checks; agents 2, groups 1, replies 2, messages 3, tokensIn 40, schema `looma-desk/backup@1`, 353 ms |
| Golden journey suite | `node --test tests/golden-journey.test.ts` | **PASS — 3 tests, 3 passed** — in-process run, CLI report and argument parsing |
| Renderer CDP suite | `node --test tests/renderer-cdp.test.ts` | **PASS — 6 tests, 6 passed** — target selection, observation failures, argument validation, missing-executable fast failure, shell and CI wiring |
| Quality gate suite | `node --test tests/quality-gate.test.ts` | **PASS — 6 tests, 6 passed** — rule analysis, changed-file selection, ratchet refusal on growth, baseline tightening |
| Isolated behaviour suite | `node --test tests/*.test.ts` | **PASS — 848 tests, 848 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo**, 62.8 s |
| Runtime verification | `node scripts/verify-runtime.mjs` | **PASS**, exit 0 — host Node v26.12.1, `node:sqlite` in host and pinned Electron 45.4.1 |
| Typechecks | five `tsc --noEmit` projects (`base`, `renderer`, `desktop`, `electron`, `node`) | **PASS** — all exit 0 |
| Icon gate | `node scripts/make-icon.mjs` → `node scripts/verify-icon.mjs` | **PASS**, exit 0 — PNG 512x512, ICO with seven sizes |
| Source + compiled bundles | `node node_modules/vite/bin/vite.js build` → `node scripts/build-main.mjs` → `node scripts/verify-desktop-bundle.mjs` | **PASS**, exit 0 — renderer bundle 418 KB, main bundle 1373 KB, bundle gate 25/25 |
| Hidden-renderer CDP against Electron | `node scripts/verify-renderer-cdp.mjs` | **NOT RUN locally** — the Electron GUI process crashes at startup in this agent session (exit code `2147483651`, reproduced with a minimal Electron app and with `--no-sandbox`/stripped environment), which also blocks the existing GUI smoke modes. The CDP protocol and DOM expressions were validated against the built renderer in headless Chrome (nine rail items, navigation to the last pane, `/api/health` 200 and authenticated invoke, zero renderer errors). The real Electron run is the `Hidden-renderer CDP check` CI step on `windows-latest` (`pnpm run verify:cdp`). |

The suite grew from 833 to 848 tests. The fifteen new cases cover the quality
gate rules and ratchet (six), the renderer CDP target selection, observation
checks, arguments and shell/CI wiring (six), and the golden journey in-process,
CLI and argument parsing (three).

## 2026-12-14 — re-review of the seven Orca capabilities (`Claude`)

This pass re-reads the seven Orca capabilities against their contracts and fixes
what the re-review found: an untracked symbolic link could make the worktree diff
view read a file outside the worktree, git read calls lacked `--no-optional-locks`
and diff calls lacked `--no-ext-diff --no-textconv`, null rate-window and trigger
timestamps became the epoch, folded repeated reset headers were not parsed, the
plugin layer had two `PluginError` classes, the manifest workdir check had a race,
and task restore accepted malformed rows without recomputing readiness. The details
are in `docs/review/CODE-DEFECTS.md`. The source-gate rows below were run directly
with Node v26.12.1 because pnpm is not on this shell's PATH; every component of
the `verify` script was run. Release artifacts were rebuilt from the clean commit
containing this section and the full artifact gate was re-run against them. The
authoritative hashes remain `release/SHA256SUMS.txt`.

| Check | Command | Result |
|---|---|---|
| Compliance | `node scripts/compliance-check.mjs` | **PASS** — 261 files scanned, 15 declared dependencies attested, 8 built-in agent catalog entries |
| Complete source gate | `verify` components run with Node v26.12.1: compliance, runtime, tests, five `tsc --noEmit`, `make-icon`, `verify-icon` | **PASS**, exit 0 — runtime PASS, **833/833 tests**, five typechecks clean, icon PASS |
| Isolated behaviour suite | `node --test tests/*.test.ts` | **PASS — 833 tests, 833 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo**, 67.5 s |
| Task ownership | `node --test tests/tasks.test.ts tests/dispatch-table.test.ts` | **PASS — 19 tests, 19 passed** — including restore refusing invalid statuses, dropping malformed dispatches and recomputing dependency readiness |
| Session resume and status | `node --test tests/session-resume.test.ts` | **PASS — 8 tests, 8 passed** — resume only when declared, invalid handle falls back to full context |
| Worktree views | `node --test tests/worktrees.test.ts` | **PASS — 17 tests, 17 passed** — status/diff only use `rev-parse`, `status`, `diff` with `--no-optional-locks` and `--no-ext-diff --no-textconv`; an untracked symlink/junction is refused rather than followed outside the worktree |
| Plugin protocol | `node --test tests/plugins.test.ts` | **PASS — 21 tests, 21 passed** — one shared `PluginError`, all manifest problems reported at once, closed capability set, distinct refusal codes, disable revokes, restore re-validates |
| Triggers | `node --test tests/triggers.test.ts` | **PASS — 16 tests, 16 passed** — including null `lastRunAt`/`createdAt` staying null on restore rather than becoming the epoch |
| Rate windows | `node --test tests/rate-windows.test.ts` | **PASS — 23 tests, 23 passed** — folded repeated reset headers parsed with real `Headers`; null/missing timestamps fall back to the clock and zero status |
| Line endings | `node --test tests/hygiene.test.ts` | **PASS** — every source file is stored with LF; a CR fails the test and names the file |
| Typechecks | five `tsc --noEmit` projects (`base`, `renderer`, `desktop`, `electron`, `node`) | **PASS** — all exit 0 |
| Source + compiled bundles | `node node_modules/vite/bin/vite.js build` → `node scripts/build-main.mjs` → `node scripts/verify-desktop-bundle.mjs` | **PASS**, exit 0 — renderer 418 KB, main 1372 KB, bundle gate 25/25 |
| Packaging | `clean:release` → icon → `vite build` → `build:main:release` → `electron-builder --win nsis zip portable` | **PASS**, exit 0 — NSIS, ZIP and portable built from the clean commit containing this section; `build-info` records `dirty false` |
| Manifest | `node scripts/checksum-release.mjs --require-all` | **PASS** — three entries, LF, no BOM, three required artifacts |
| Clean-checkout release gate | `node scripts/verify-release.mjs` | **PASS**, exit 0 — clean checkout, `build-info` commit/tree match HEAD, zip `app.asar` and build-info byte-identical to the unpacked tree, strict bundle gate and 3/3 checksum hashes |

The suite grew from 829 to 833 tests. The four new cases cover the symlink escape
refusal, folded reset headers, null rate-window timestamps and task restore
validation; one assertion was added to the existing trigger restore test.

## 2026-12-14 — seven Orca capabilities applied

The rows below describe the tree at that pass (829 tests); the re-review section
above supersedes those counts. This pass applies all seven items the Orca comparison put forward: task ownership
with a completion rule, provider session resume, a one-line status comment,
worktree read-only change views, a plugin protocol for out-of-process adapters,
scheduled and webhook triggers, and visible 429 rate windows. The contracts are
written down in `docs/spec/PLUGIN-PROTOCOL.md`, `docs/spec/TRIGGERS.md` and
`docs/spec/RATE-WINDOWS.md`. The rows below describe the current tree; the release
artifacts were rebuilt from the clean commit containing this section and the full
artifact gate was re-run against them. The authoritative hashes remain
`release/SHA256SUMS.txt`.

| Check | Command | Result |
|---|---|---|
| Compliance | `node scripts/compliance-check.mjs` | **PASS** — 261 files scanned, 15 declared dependencies attested, 8 built-in agent catalog entries |
| Complete source gate | `pnpm run verify` | **PASS**, exit 0 — compliance, runtime, **829/829 tests**, five typechecks and icon |
| Isolated behaviour suite | `node --test tests/*.test.ts` | **PASS — 829 tests, 829 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo**, 49.8 s |
| Task ownership | `node --test tests/tasks.test.ts tests/dispatch-table.test.ts` | **PASS — 18 tests, 18 passed** — only the active dispatch completes a task, stale or duplicate reports are refused, three failures block it, `block()` abandons a running attempt, a task another task depends on cannot be deleted, and a restart returns a dispatched task with no running dispatch to ready |
| Session resume and status | `node --test tests/session-resume.test.ts` | **PASS — 8 tests, 8 passed** — resume is used only when the adapter declares `session:resume`, and a handle that is not in the transcript falls back to the full context |
| Worktree views | `node --test tests/worktrees.test.ts` | **PASS — 16 tests, 16 passed** — status and diff run only `rev-parse`, `status` and `diff`; a path git did not report never reaches argv; both views are read-only local API channels |
| Plugin protocol | `node --test tests/plugins.test.ts` | **PASS — 21 tests, 21 passed** — a refused manifest lists every problem at once, the command must be an absolute existing path, the capability set is closed, timeout/oversize/unknown-kind/no-reply have distinct codes, disabling revokes, restore re-validates |
| Triggers | `node --test tests/triggers.test.ts` | **PASS — 16 tests, 16 passed** — the secret is stored as a digest and shown once, missed slots are not replayed, three consecutive failures pause the trigger, the inbound endpoint requires the secret and never returns conversation content |
| Rate windows | `node --test tests/rate-windows.test.ts` | **PASS — 21 tests, 21 passed** — `Retry-After` is honoured (short waits retried, long ones fail with the stated deadline), a window survives a restart, and failover skips a cooling target while saying so |
| Line endings | `node --test tests/hygiene.test.ts` | **PASS** — every source file is stored with LF; a CR fails the test and names the file |
| Typechecks | five `tsc --noEmit` projects in `verify` | **PASS** — `base`, `renderer`, `desktop`, `electron` (CJS host) and `node` (ESM entry points) |
| Source + compiled bundles | `pnpm run verify:source` | **PASS**, exit 0 — source gate, `vite build` (renderer 418 KB), `build:main` (1369 KB), bundle gate 25/25 |
| Packaging | `clean:release` → icon → `vite build` → `build:main:release` → `electron-builder --win nsis zip portable` (output `C:/looma-release`, ASCII path per `docs/SIGNING.md`) | **PASS**, exit 0 — NSIS, ZIP and portable built from the clean commit containing this section; `build:main:release` recorded the commit with `dirty false` |
| Manifest | `node scripts/checksum-release.mjs --require-all` | **PASS** — three entries, LF, no BOM, three required artifacts |
| Clean-checkout release gate | `pnpm run verify:release` | **PASS**, exit 0 — clean checkout, `build-info` commit/tree match HEAD, zip `app.asar` and build-info byte-identical to the unpacked tree, strict bundle gate and 3/3 checksum hashes |

The suite grew from 741 to 829 tests. The 88 new cases cover task ownership and
dispatch completion, session resume and its fallback, the worktree status and diff
views, manifest validation and the plugin turn contract (including timeout, oversize
and a missing reply), the trigger store's schedule and secret handling, the inbound
webhook endpoint, `Retry-After` parsing, the persisted rate windows and failover's
cooling skip, and the LF line-ending gate.

## 2026-12-13 — five Orca-inspired capabilities (`Claude`)

This pass implements the five items the Orca study had left open: context
compaction, native notifications, per-agent worktree isolation, streaming output,
and automatic provider failover. Design rationale is in `docs/REVIEW.md`. The
rows below describe the current tree; the release artifacts were rebuilt from the
clean commit containing this section and the full artifact gate was re-run against
them. The authoritative hashes remain `release/SHA256SUMS.txt`.

| Check | Command | Result |
|---|---|---|
| Compliance | `node scripts/compliance-check.mjs` | **PASS** — 236 files scanned, 15 declared dependencies attested, 8 built-in agent catalog entries |
| Complete source gate | `pnpm run verify` | **PASS**, exit 0 — compliance, runtime, **741/741 tests**, five typechecks and icon |
| Isolated behaviour suite | `node --test tests/*.test.ts` | **PASS — 741 tests, 741 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo**, 1784 ms |
| New feature suites | `node --test tests/failover.test.ts tests/streaming.test.ts tests/notifications.test.ts tests/worktrees.test.ts` | **PASS — 34 tests, 34 passed** — failover eligibility/refusal, SSE delta order, focus suppression, managed-root persistence |
| Failover end to end | `node --test tests/model-e2e.test.ts` | **PASS — 4 tests, 4 passed** — a real HTTP 401 on the primary is answered by the fallback, the round reports `failovers: 1` and the serving target, and removing the backup provider strips the dangling fallback |
| Compaction | `node --test tests/security-context.test.ts` | **PASS** — trimmed history is folded into a labelled, budget-paid, deterministic digest; `digestMaxTokens: 0` disables it |
| Typechecks | five `tsc --noEmit` projects in `verify` | **PASS** — `base`, `renderer`, `desktop`, `electron` (CJS host) and `node` (ESM entry points) |
| Source + compiled bundles | `pnpm run verify:source` | **PASS**, exit 0 — source gate, `vite build` (renderer 395 KB), `build:main` (1268 KB), bundle gate 22/22 |
| Packaging | `pnpm run dist:release` | **PASS**, exit 0 — NSIS, ZIP and portable built from the clean commit containing this section; `build:main:release` recorded the commit with `dirty false` |
| Manifest | `node scripts/checksum-release.mjs --require-all` | **PASS** — three entries, LF, no BOM, three required artifacts |
| Clean-checkout release gate | `pnpm run verify:release` | **PASS**, exit 0 — clean checkout, `build-info` commit/tree match HEAD, zip `app.asar` and build-info byte-identical to the unpacked tree, strict bundle gate and 3/3 checksum hashes |

The suite grew from 702 to 741 tests. The 39 new cases cover the digest
(deterministic, labelled, budgeted, disable-able), streaming assembly and cancel,
focus-suppressed notifications, worktree create/list/remove plus restore
validation, failover eligibility and refusal paths, engine aggregation, and the
real-HTTP fallback journey.

## 2026-12-13 — real-provider live pass (`Claude`)

ALEX supplied a live OpenAI-compatible endpoint and key for the one check the
previous passes had to leave open. The key travelled through environment variables
only: it is not in this tree, not in the smoke output, and the script refuses to
print a report that contains it. The endpoint host and model are recorded below;
the credential is redacted.

| Check | Command | Result |
|---|---|---|
| Real provider, end to end | `LOOMA_LIVE_API_KEY=… LOOMA_LIVE_BASE_URL=… LOOMA_LIVE_MODEL=… pnpm run verify:live:real` | **PASS** — discovery listed 13 models with the target present, the probe answered in 536 ms, a bound agent's round completed against `api.agnes-ai.cn` (`agnes-3.0-flash`, 90 input / 5 output tokens), an unbound agent still used the offline mock, and the ledger recorded the provider's counts |
| Live smoke suite | `pnpm run verify:live` | **PASS** — local model path (fake endpoint, cost arithmetic exact), remote pairing/revoke (`403` before the grant, `401 device was revoked`), mobile flow (shell `200`, `403` before the grant, success after it) |
| Security live smoke | `node scripts/smoke-security-live.mjs` | **PASS** — unauthenticated/wrong token `401`, pairing `403`×5 then `429`, a long context trimmed by 186 messages to ~1428 tokens with the trim reported |
| Complete source gate | `pnpm run verify` | **PASS**, exit 0 — compliance over **229 files**, 15 dependencies, 8 catalog entries, **702/702 tests**, five typechecks and icon |
| Source + compiled bundles | `pnpm run verify:source` | **PASS**, exit 0 |
| Packaging and release gate | `pnpm run dist:release` → checksums → `pnpm run verify:release` | **PASS**, from the commit containing this section — clean checkout, build-info commit/tree match HEAD, zip `app.asar` byte-identical to the unpacked tree |

The new `scripts/smoke-model-real.mjs` reads `LOOMA_LIVE_API_KEY`,
`LOOMA_LIVE_BASE_URL` and `LOOMA_LIVE_MODEL` from the environment. It stores the
key only in the host's in-memory credential store and scrubs it from errors and
from the JSON report; there is deliberately no default key and no committed
fixture file. For deterministic re-runs it can record one pass with
`LOOMA_LIVE_RECORD=<file>` and replay it without network or a real key with
`LOOMA_LIVE_REPLAY=<file>`; the two variables are mutually exclusive, and the
cassette stores response bodies only, never request headers or the key.
`pnpm run verify:live` stays offline and keyless, so the two remain separate: the
fake-endpoint smoke checks cost arithmetic deterministically, and the real smoke
checks that the same path works against a live provider.

A physical phone and code signing are still open; neither is claimed by this pass.

## 2026-12-13 — live agent activity follow-up (`Claude`)

This section records the pass that finishes the work left after the final audit: a
read-only live-activity view informed by the `stablyai/orca` study (rationale in
`docs/REVIEW.md`) and the fresh packaged-window check the README still listed as
outstanding. It supersedes the final-audit section below for the current tree; the
artifacts are rebuilt from the commit containing this file.

| Check | Command | Result |
|---|---|---|
| Compliance | `node scripts/compliance-check.mjs` | **PASS** — 228 files scanned, 15 declared dependencies attested, 8 built-in agent catalog entries |
| Complete source gate | `pnpm run verify` | **PASS**, exit 0 — compliance, runtime, 702 tests, five typechecks and icon |
| Isolated behaviour suite | `node --test tests/*.test.ts` | **PASS — 702 tests, 702 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo** |
| Activity regressions | `node --test tests/group-engine.test.ts tests/app-host.test.ts` | **PASS — 30 tests, 30 passed** — brackets every adapter call, balances on success/adapter failure, survives a throwing observer, and the host view is empty again after the round |
| Typechecks | five `tsc --noEmit` projects in `verify` | **PASS** — `base`, `renderer`, `desktop`, `electron` (CJS host) and `node` (ESM entry points) |
| Source + compiled bundles | `pnpm run verify:source` | **PASS**, exit 0 — the source gate plus `vite build`, `build:main` and the source bundle checks |
| Packaging | `pnpm run dist:release` | **PASS**, exit 0 — NSIS, ZIP and portable artifacts produced from the committed tree |
| Manifest | `node scripts/checksum-release.mjs --require-all` | **PASS** — three entries, LF, no BOM |
| Clean-checkout release gate | `pnpm run verify:release` | **PASS**, exit 0 — clean checkout, `build-info` commit/tree match HEAD, zip `app.asar` and build-info byte-identical to the unpacked tree, strict bundle and checksum gates |
| Packaged smoke | `release/win-unpacked/Looma Desk.exe` with `LOOMA_SMOKE=1` | **PASS** — `SMOKE PASS`, `packaged true`, host + web server started, renderer served from `resources/renderer`, remote gateway off |
| Packaged window, fresh | launched `release/win-unpacked/Looma Desk.exe` normally (with inherited `ELECTRON_RUN_AS_NODE` cleared) | **PASS** — `MainWindowTitle = Looma Desk`, `Responding = True`; log: `window created` → `dom ready` → `did-finish-load http://127.0.0.1:<port>/#looma-token=redacted` → `window shown  ready-to-show`; `GET /api/health` → `200 {"ok":true}` |

The suite grew from 698 to 702 tests: the four new cases cover activity bracketing,
balance on a failed adapter, a throwing observer, and the host's refcounted view.
The authoritative artifact hashes are `release/SHA256SUMS.txt`; they are not copied
here because rebuilding the same commit changes the bytes.

## 2026-12-13 — final independent audit (superseded by the section above)

This section records the final audit pass: archive content validation (including the POSIX
tar path), private-runtime pinning for pnpm and yarn, machine-checked build provenance, and
the regressions those changes required. The `release/` recorded here was built from the
commit containing this section; the live-activity section above is the current tree.

| Check | Command | Result |
|---|---|---|
| Compliance | `node scripts/compliance-check.mjs` | **PASS** — 228 files scanned, 15 declared dependencies attested, 8 built-in agent catalog entries |
| Complete source gate | `pnpm run verify` | **PASS**, exit 0 — compliance, runtime, 698 tests, five typechecks and icon |
| Isolated behaviour suite | `node --test tests/*.test.ts` | **PASS — 698 tests, 698 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo** |
| Typechecks | five `tsc --noEmit` projects in `verify` | **PASS** — `base`, `renderer`, `desktop`, `electron` (CJS host) and `node` (ESM entry points) |
| Targeted regressions | `node --test tests/package-manager.test.ts tests/runtime.test.ts tests/build-info.test.ts` | **PASS — 73 tests, 73 passed**, covering real pnpm/yarn layouts, cleanup boundaries, global pax rejection and the build-info document |
| Source + compiled bundles | `pnpm run verify:source` | **PASS**, exit 0 — the source gate plus `vite build`, `build:main` and the source bundle checks; packaged and artifact checks are SKIP until `release/` is built |

The suite grew from 680 to 698 tests. The new cases assert the pnpm install flag and
remove behaviour separately, the per-command PATH prepend, pnpm/yarn home cleanup with a
remaining package and with a remaining shim, safe relative symlink acceptance plus
absolute/escaping-link refusal, the 1 GiB and 200,000-entry ceilings, global pax
rejection, and the build-info document's bytes.

**Release acceptance is a post-commit step.** From the clean commit containing this
section the sequence is:

```sh
pnpm run dist:release
node scripts/checksum-release.mjs --require-all
pnpm run verify:release
```

`build:main:release` passes `--require-clean` to `scripts/build-info.mjs`, so a dirty tree
cannot produce a release build. The resulting `dist/build-info.json` records the commit,
tree, dirty flag, status hash and build time, and is embedded both in the asar and in
`resources/`. `verify:release` requires a clean checkout, matches the packaged commit and
tree with HEAD, checks the zip's `resources/build-info.json` and `resources/app.asar`
byte-for-byte against the unpacked tree, then runs the strict bundle and checksum gates.
The authoritative artifact hashes are `release/SHA256SUMS.txt`, generated from the bytes
actually produced. They are not copied into this tracked file because rebuilding the same
commit changes the bytes.

## 2026-12-13 — store, models and runtime follow-up (source commit `21a505c`, historical)

This section records the follow-up pass that acts on audit items 1–4 from seq 69 and the
store-state defects found in the same review. The source commit is `21a505c`. It is
historical: the release now belongs to the commit containing the final-audit section
above, and the artifact hashes below are superseded by `release/SHA256SUMS.txt`.

| Check | Command | Result |
|---|---|---|
| Compliance | `node scripts/compliance-check.mjs` | **PASS** — 223 files scanned, 15 declared dependencies attested, 8 built-in agent catalog entries |
| Complete source gate | `pnpm run verify` | **PASS**, exit 0 — compliance, runtime, tests, five typechecks and icon |
| Isolated behaviour suite | `node --test tests/*.test.ts` | **PASS — 680 tests, 680 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo**, 6161.7512 ms |
| Typechecks | five `tsc --noEmit` projects in `verify` | **PASS** — `base`, `renderer`, `desktop`, `electron` (CJS host) and `node` (ESM entry points) |
| Source + compiled bundles | `pnpm run verify:source` | **PASS**, exit 0 — compliance, runtime, 680 tests, five typechecks, icon, `vite build` (396.55 kB renderer bundle), `build:main` (1224 KB) and the bundle gate 22/22 |
| Packaging | `pnpm run dist:release` | **PASS**, exit 0 — `Looma Desk-0.5.0-x64.zip` 153,745,291 B, `Looma Desk-0.5.0-x64.exe` (NSIS) 121,740,994 B, `Looma Desk-0.5.0-portable.exe` 110,722,952 B |
| Manifest | `node scripts/checksum-release.mjs --require-all` | **PASS** — three entries, LF, no BOM |
| Clean-checkout release gate | `pnpm run verify:release` | **PASS**, exit 0 — clean checkout, 13/13 checksum checks and 22/22 bundle checks, no SKIPs. This result applies to the `21a505c` build described in this historical section |
| Packaged smoke | `release/win-unpacked/Looma Desk.exe` with `LOOMA_SMOKE=1` | **PASS** — `SMOKE PASS`, `packaged true`, host + web server started, renderer served from `resources/renderer` |

`release/SHA256SUMS.txt` for this build:

```
bf8de41a7f50a085f9bacbe9adc5d2e6964c2acfcb0eaddfeb90396550de69dd  Looma Desk-0.5.0-x64.exe
64df14651cda6f9f7024775075f861ee812ecc2cd1acf6793c0736a8ec8cb4ef  Looma Desk-0.5.0-x64.zip
be20957b3f9af9a4c821492324dc35af9750add160f44ebc6605de71f12478c1  Looma Desk-0.5.0-portable.exe
```

The suite grew from 656 to 680 tests: archive-entry validation (including a real
central-directory ZIP and a hostile entry refused before tar), npm prefix planning and
probing, store-state derivation, and the draft provider test.

## 2026-12-12 — sequential repair pass (`5e826dd`)

This section records the repair tree committed as `5e826dd`, the first tree whose
clean-checkout release gate ran. Its source, probe, packaging and checksum evidence is in
the "UI probe pass" section below, which superseded the artifact hashes here until the
2026-12-13 section above. Everything in this section remains accurate for `5e826dd`.

| Check | Command | Result |
|---|---|---|
| Compliance | `node scripts/compliance-check.mjs` | **PASS** — 220 files scanned, 15 declared dependencies attested, 2 built-in catalogue entries |
| Storage runtime | `node scripts/verify-runtime.mjs` | **PASS** — host Node v26.12.1 and Electron 45.4.1 / Node 24.22.3 expose `node:sqlite`; Electron version lockfile-pinned |
| Complete source gate | `pnpm run verify` | **PASS**, exit 0 — compliance, runtime, tests, five typechecks and icon |
| Isolated behaviour suite | `node --test tests/*.test.ts` | **PASS — 633 tests, 633 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo**, 1531.9112 ms |
| Typechecks | five `tsc --noEmit` projects in `verify` | **PASS** — `base`, `renderer`, `desktop`, `electron` (CJS host) and `node` (ESM entry points) |
| Icon | `node scripts/make-icon.mjs && node scripts/verify-icon.mjs` | **PASS** — 512×512 PNG, 7 ICO entries, 74 sampled colours |
| Source + compiled bundles | `pnpm run verify:source` | **PASS**, exit 0 — compliance, runtime, 633 tests, five typechecks, icon, `vite build` (477 ms), `build:main` (1196 KB) and the bundle gate |
| Fresh release artifacts + checksums | `pnpm run dist:release`, `node scripts/checksum-release.mjs --require-all`, `node scripts/verify-checksums.mjs --require-distributables`, `node scripts/verify-desktop-bundle.mjs --require-distributables` | **PASS** — all three artifacts rebuilt from the verified tree; manifest is LF/no-BOM and matches all three hashes (see below) |
| Artifact boot probes | extracted ZIP + portable `.exe` + silent installer | **PASS** — `SMOKE PASS` on all three; extracted ZIP answers `GET /` → 200, JS asset → 200, `/api/health` → 200 `{"ok":true}` |
| Clean-checkout release gate | `pnpm run verify:release` | **PASS**, exit 0 at `5e826dd` — version preflight, clean checkout, all three exact filenames, strict bundle gate, strict checksum gate |

The suite uses Node's default per-file isolation. The old
`--test-isolation=none` flag is neither required nor used: locale tests mutate a module
preference, so sharing one process let one file contaminate another.

### What this pass added to the evidence

- **Release ordering:** tag/version preflight and source verification happen before
  packaging; asar, ZIP, exact-name, runtime-leftover and checksum checks happen afterward.
- **Persistence:** injected SQLite commit failures leave changed rows and deletions
  pending; seen/live state and adopted deletion baselines advance only after a successful
  commit. Restart recovery is covered.
- **Remote security:** canonical Ed25519 SPKI keys on both sides, duplicate-key and
  revoked-key refusal, session/device/public-key binding, strict signed-request shape and
  timestamp validation, replay rejection, proof throttling, capability default-deny,
  dispatch-failure audit correction and single oversized-body audit events.
- **Interface feedback:** store-level asynchronous error capture, panel and global error
  channels, no stale success notice after failed follow-up work, and drafts cleared only
  after confirmed success without erasing newly typed text.
- **Reachability:** rail/keyboard/command-palette navigation shares one implementation;
  pane-entry loads are guarded; locale initializes before first render; diagnostic
  copying uses an allow-list and redaction; mobile refresh surfaces partial failures and
  uses stable error codes instead of parsing translated prose.
- **Navigation and startup:** desktop navigation compares URL origins and paths, external
  schemes are allow-listed, and smoke mode proves only main/CommonJS loading, host/HTTP
  startup and renderer serving — not a BrowserWindow or agent process.

Historical sections below remain for traceability. Their counts, artifact hashes and
packaged observations apply only to the trees named there.

### Release artifacts rebuilt from this tree (2026-12-12, 15:30–15:33, commit `5e826dd`)

Built only after the source gate above returned exit 0 **and** the tree was committed, so the
packaged bytes belong to the verified code rather than to an earlier tree, and the
clean-checkout gate had something clean to check.

| Step | Command | Result |
|---|---|---|
| Source gate on the committed tree | `pnpm run verify:source` | **PASS**, exit 0 — 220 files / 15 deps compliance, 633 tests, five typechecks, icon, `vite build`, `build:main` 1196 KB, bundle gate 14/14 |
| Packaging | `pnpm run dist:release` | **PASS**, exit 0 — `Looma Desk-0.5.0-x64.zip` 153,732,767 B, `Looma Desk-0.5.0-x64.exe` (NSIS) 121,729,798 B, `Looma Desk-0.5.0-portable.exe` 110,715,062 B |
| Manifest | `node scripts/checksum-release.mjs --require-all` | **PASS** — three entries, LF, no BOM |
| Strict bundle gate | `node scripts/verify-desktop-bundle.mjs --require-distributables` | **PASS** — 22/22 checks, no SKIPs (asar 1620 KB, no `node_modules`, no runtime state, ZIP carries renderer + asar) |
| Checksum gate | `node scripts/verify-checksums.mjs --require-distributables` | **PASS** — 13/13, hashes match the bytes on disk |
| Clean-checkout release gate | `pnpm run verify:release` | **PASS**, exit 0 — `release checkout is clean at 5e826dd1f1df`, then bundle and checksum gates |
| Checksums, read the way a stranger reads them | `cd release && sha256sum -c SHA256SUMS.txt` | **PASS** — 3/3 `OK` |
| Packaged app, from the extracted ZIP | unzipped outside the repo, launched `Looma Desk.exe` with `LOOMA_SMOKE=1` (and `ELECTRON_RUN_AS_NODE` unset) | **PASS** — `SMOKE PASS`, `packaged true`, host + web server started, renderer served from `resources/renderer` |
| Renderer actually served | installed build running normally, `GET` on its loopback port (`127.0.0.1:49285`) | **PASS** — `did-finish-load` in `startup.log`; `/` → `200 text/html` (397 B), `assets/index-BmCSs_Bn.js` → `200`, `content-length: 386,505`, `/api/health` → `200 {"ok":true}`; the served JS is byte-identical to `dist/renderer/assets/index-BmCSs_Bn.js` (`sha256 3aa10e0a…`) |
| Portable executable | `Looma Desk-0.5.0-portable.exe` with the smoke environment | **PASS** — extracts to `%TEMP%`, `SMOKE PASS` |
| NSIS installer, end to end | installer `/S /D=C:\Temp\LoomaDeskSmoke` → installed `Looma Desk.exe` smoke → `Uninstall Looma Desk.exe /S` | **PASS** — installed tree boots (`SMOKE PASS`, asar at `C:\Temp\LoomaDeskSmoke\resources\app.asar`); uninstall removed the directory, the desktop shortcut, the start-menu shortcut and the `HKCU` uninstall entry `74a01935-8879-544f-890f-fa85bc5c1cb2` |

`release/SHA256SUMS.txt` for this build:

```
8de0583a550da247693b44f6e2fcea828025ff3b3412d901b647e39ee74a063c  Looma Desk-0.5.0-x64.exe
9d1ce890c1252bddd45b6cc94f2245a0696f333642167739501b1d305bea416a  Looma Desk-0.5.0-x64.zip
c458cb447cae189fefdebf3fa385ec02b38518a57233bf6b94afabf4de427e8c  Looma Desk-0.5.0-portable.exe
```

These are **not** the hashes of the 14:52 build. electron-builder's archive bytes are not
reproducible, so a rebuild of the same commit yields different hashes — publish the manifest
that belongs to the uploaded bytes, not an earlier one.

Three things cost time here and are worth writing down:

- **A second launch hangs on the single-instance lock.** Running the smoke probe while another
  copy of the app was still alive produced no report and a 120 s timeout; the same command
  passes instantly once no `Looma Desk.exe` process remains. Kill leftovers between probes.
- **`ELECTRON_RUN_AS_NODE=1` in the shell breaks a direct launch** with
  `bad option: --no-sandbox` — the same trap already recorded below for the packaged window.
  Every probe therefore spawns the exe from Node with that variable and `NODE_EXTRA_CA_CERTS`
  deleted.
- **NSIS `/D=` needs a native path with backslashes.** `--no-sandbox` is passed through the
  installer's own argument parser, and a forward-slash `/D` path concatenated its last
  segments (`...\looma-install` + `app2` → `...\looma-installapp2`), which looks exactly like
  “the installer ignored `/D`”. It had not.

**Run now:** `pnpm run verify:release` in full (not `--artifacts-only`) — it needs a clean
checkout, so it only becomes runnable once the repair tree is committed. The remaining
unrun checks are the live smokes (`verify:live`): they need paid provider keys and a physical
phone, and are still listed as open items in `docs/compliance/EVIDENCE.md`.

### Second independent re-check, 2026-12-12 (after `5e826dd`)

Re-run on the committed tree by someone other than the author of the pass, on Node
v24.18.0 (the section above measured v26.12.1 — both runtimes pass). Everything claimed
held; one surface defect did not, and it was found by asking a running server for paths
nobody had asked it for.

| Re-check | Result |
|---|---|
| `pnpm run verify` | **PASS** — 220 files, **633 tests**, five typechecks, icon |
| `pnpm run verify:release` | **PASS** — version/clean-checkout preflight, 3 artifacts, bundle gate, checksum gate (LF, no BOM, final newline, manifest covers all three) |
| Three live smokes (`remote`, `mobile`, `security`) | **PASS** — revoke → `401`, `403 capability not granted` before a grant, pairing `403`×5 then `429` |
| Packaged app: remote start → TLS phone page → stop | **PASS** — `{"ok":true,"url":"https://10.144.0.2:4311"}`, `GET /m` → **200**, `remote.stop` ok, driven through DevTools against the shipped `.exe` |
| Gateway path probing (`/api/xevil`, `/invoke` without a session, unknown asset) | **PASS** — `404`, `401`, `404`; no shell is served for an API or asset path |
| **Local API path probing** | **FAIL** — `/api/xevil`, `/api/` and `GET /api/invoke` all answered `200 text/html` with the SPA shell. Fixed; see `docs/REVIEW.md` item 63 |
| `tests/release-gate.test.ts` meta-tests | **PASS** — corrupt asar, contaminated ZIP and a missing distributable all fail the gate as intended |

The local-surface defect is the mirror image of the remote fix in the same commit: the
gateway learned to refuse `/api/xevil` while the local server still handed it the app
shell. It is fixed now (API paths answer `404`/`405`, never HTML) and covered by a test
that fails on the previous tree.

One consequence to keep in mind before publishing: the artifacts built from `5e826dd` were
superseded twice — first by the local-surface fix (`9e46c98`), then by the UI probe fixes
(`93a50ee`). The `release/` then belonged to `93a50ee`; the current `release/` is built
from the 2026-12-13 section at the top of this file.

## 2026-12-12 — UI probe pass (committed as `93a50ee`)

A CDP probe clicked the 21 visible buttons through 221 steps. Reviewing it against the
source and re-running its claims in the real window showed that most of its
`not found` / `unchanged` rows were defects in the probe driver (exact text matching that
ignored version suffixes, pane steps hitting same-named rail buttons, a mid-run locale
switch, a wrong palette selector, a click swallowed by a palette backdrop, and malformed
key events). Two rows reproduced: a command-palette index that ran a different command
than the row showed, and a `data-theme="undefined"` attribute written for the system
theme. Both are fixed; see `docs/REVIEW.md` items 68 and 69.

| Check | Command | Result |
|---|---|---|
| Isolated behaviour suite | `node --test tests/*.test.ts` | **PASS — 635 tests, 635 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo**, 1624.6107 ms |
| Complete source gate | `pnpm run verify` | **PASS**, exit 0 — compliance over 220 files / 15 dependencies, runtime, **635/635 tests**, five typechecks and icon |
| Source + compiled bundles | `pnpm run verify:source` | **PASS**, exit 0 — the source gate plus `vite build` (386.60 kB renderer bundle), `build:main` (1196 KB) and the bundle gate |
| Live probe: theme | DevTools protocol against the running app | **PASS** — dark → `data-theme="dark"`; system → attribute `null` (absent, not `"undefined"`) |
| Live probe: palette | DevTools protocol against the running app | **PASS** — clicking the “跳转到模型” row opens Models; ArrowDown once then Enter on the first row opens Memory; palette closes after both |
| Console health | all three probe sessions | **PASS** — 0 console errors |
| Packaging | `pnpm run dist:release` | **PASS**, exit 0 — `Looma Desk-0.5.0-x64.zip` 153,732,818 B, `Looma Desk-0.5.0-x64.exe` (NSIS) 121,729,799 B, `Looma Desk-0.5.0-portable.exe` 110,713,981 B |
| Manifest | `node scripts/checksum-release.mjs --require-all` | **PASS** — three entries, LF, no BOM |
| Strict gates | `node scripts/verify-checksums.mjs --require-distributables`, `node scripts/verify-desktop-bundle.mjs --require-distributables` | **PASS** — 13/13 checksum checks and 22/22 bundle checks, no SKIPs |
| Clean-checkout release gate | `pnpm run verify:release` | **PASS**, exit 0 — `release checkout is clean at 93a50ee5421e` |
| Packaged smoke | `release/win-unpacked/Looma Desk.exe` with `LOOMA_SMOKE=1` | **PASS** — `SMOKE PASS`, `packaged true`, host + web server started, renderer served from `resources/renderer` |
| Deliverable bytes, booted from the extracted ZIP | `Looma Desk-0.5.0-x64.zip` unzipped to a fresh temp directory, then `Looma Desk.exe` with `LOOMA_SMOKE=1` | **PASS** — `SMOKE PASS`, exit 0, `packaged true`, `app.asar` and renderer served from the extracted tree (`...\looma-zip-smoke-93a50ee\resources\...`) |

`release/SHA256SUMS.txt` for this build:

```
09dfff894cea69e84cce14365aaac40749e3446f06b64ecfbd335b46fbc0f8ce  Looma Desk-0.5.0-x64.exe
6232619a9e8eb2f987c30ceb1ec448d173aa22e2d7bed091be58f24a3699bf3c  Looma Desk-0.5.0-x64.zip
8e4bc3472e2bced1c59f5b913f92f45a2c31ed1b4e90155796850e8bbc52c382  Looma Desk-0.5.0-portable.exe
```

These replace the `5e826dd` build listed above. electron-builder output is not
reproducible, so the manifest must travel with these exact bytes.

## 2026-12-12 — earlier release-gate and hardening evidence (historical)

> These rows predate the persistence, remote-security, UI and reachability repairs above.
> They are not final-tree acceptance evidence.

| # | Check | Command | Result |
|---|---|---|---|
| 1 | Compliance gate | `node scripts/compliance-check.mjs` | **PASS** — 206 files, 14 deps, 2 catalogue entries |
| 2 | Storage runtime | `node scripts/verify-runtime.mjs` | **PASS** — `node:sqlite` on host Node 24.18.0 and Electron 45.4.1 / Node 24.22.3 |
| 3 | Behaviour tests | `node --test --test-isolation=none tests/*.test.ts` | **PASS** — **538 tests, 538 passed, 0 failed, 0 skipped** |
| 4 | Typechecks | five `tsc --noEmit` projects | **PASS** — `base`, `renderer`, `desktop`, `electron` (CJS host) and `node` (the two ESM entry points `serve.ts` / `main.ts`, which no other project included) |
| 5 | Icon | `node scripts/icon…` | **PASS** — 512×512 PNG, 7 ICO entries, 74 sampled colours |
| 6 | Packaging | `node --use-system-ca node_modules/electron-builder/cli.js --win zip portable nsis` | **PASS** — `app.asar` **1 579 KB**, exe 238 MB, zip **147 MB**, portable **106 MB**, NSIS **116 MB** |
| 7 | Bundle integrity | `node scripts/verify-desktop-bundle.mjs` | **PASS** — 14/14, including "packaged tree carries no runtime state" |
| 8 | Artifact hygiene | inspected `Looma Desk-0.5.0-x64.zip` | **PASS** — 83 entries, no `data/` Chromium profile, no `startup.log` (the v0.5.0 zip shipped both, including the build machine's paths) |
| 9 | Checksums, read the way a stranger reads them | `cd release && sha256sum -c SHA256SUMS.txt` | **PASS** — 3/3 `OK`, after the fix below. `Get-FileHash` alone had hidden the defect |
| 10 | Desktop remote, measured in the packaged app | DevTools protocol → `looma:remote.start` → TLS `GET /m` | **PASS** — `{"ok":true,"url":"https://10.144.0.2:4311","fingerprint":"7A49-35EC-297E-E0CE"}`, `https://127.0.0.1:4311/m` → **200**, `remote.stop` ok |

What changed in this pass, and why, is recorded in `docs/REVIEW.md` § "2026-12-12 —
hardening pass: the wiring audit" (items 45–59). The two behavioural claims worth
naming here:

- **The desktop can now start remote access.** The shell assigns a
  `RemoteController` to the host before the window exists; previously the controller
  was only assigned by `serve.ts`, so the packaged app answered "run with --remote".
  Regression coverage: `tests/hardening.test.ts` (grant + devices channels) and the
  existing `secure-gateway.test.ts` (pairing → handshake → grant → invoke).
- **A read-only phone can be granted sending from the interface.** `remote.grant` is
  allow-listed to `group.send`, capped at one hour and audited; the Remote pane lists
  paired devices (a channel that did not exist, so revoke was unreachable too).

Not re-run in this pass: the three live smoke scripts (`verify:live`) against a real
provider and a real phone. The protocol paths they exercise are covered by the suite;
`docs/compliance/EVIDENCE.md` § 2 records why a physical phone is still an open item.

### Independent re-check, 2026-12-12 (evening)

Re-run on the committed tree, not by the author of the pass. Everything below held;
one thing did not, and it was the kind of thing that only breaks for other people.

| Re-check | Result |
|---|---|
| `pnpm run verify` with `LOOMA_VERIFY_REQUIRE_DISTRIBUTABLES=1` | **PASS** — 206 files, 538 tests, five typechecks, bundle 14/14 |
| Three live smokes (`remote`, `mobile`, `security`) | **PASS** — revoke → `401`, `403 capability not granted` before a grant, pairing `403`×5 then `429` |
| Packaged tree carries the new wiring | **PASS** — `remoteController`, the fixed grant refusal text and `looma:remote.devices` all present inside `app.asar` |
| `remote.grant` reachable from a phone | **NO** — correctly absent from `CHANNEL_CAPABILITY`; a remote caller gets `400 channel not remotely exposed` plus an audit row |
| Desktop remote, driven through DevTools into the packaged app | **PASS** — `remote.start` → `https://10.144.0.2:4311`, phone page `200`, `remote.stop` ok |
| `release/SHA256SUMS.txt` checked the way a stranger checks it | **FAIL** — see below. Fixed; the gate now covers it |

#### The checksum file could not be checked outside Windows

`release/SHA256SUMS.txt` was regenerated by the release recipe, which used
PowerShell 5.1's `Set-Content -Encoding utf8`. That writes **EF BB BF** at the start of
the file and **CRLF** at the end of every line. The hashes were correct — `Get-FileHash`
and `certutil` read the file fine — but every other tool does not:

```
$ cd release && sha256sum -c SHA256SUMS.txt
sha256sum: 'Looma Desk-0.5.0-x64.exe'$'\r': No such file or directory
Looma Desk-0.5.0-x64.exe: FAILED open or read
sha256sum: WARNING: 1 line is improperly formatted
```

That is the default tool on Linux, macOS, WSL and Git Bash — i.e. most people who ever
follow the README's "verify the download against SHA256SUMS.txt". A checksum nobody can
check is worse than no checksum, because it teaches the downloader to skip the step.

Fixes:

1. `release/SHA256SUMS.txt` rewritten as LF with no BOM; `sha256sum -c` now prints
   `OK` for all three artifacts.
2. `.github/workflows/release.yml` writes the file through
   `[System.IO.File]::WriteAllText(..., UTF8Encoding($false))` with `` `n `` line
   endings, so the next release cannot regress. A `node scripts/verify-checksums.mjs`
   step follows it in the workflow.
3. The earlier gate made `scripts/verify-checksums.mjs` part of `pnpm run verify`.
   The sequential repair moved it back to a **post-build** release step: a source-only
   checkout has no artifacts. It still fails on a BOM, on CRLF, on an unparseable line,
   on a missing file and on a hash mismatch — the five ways this file can be wrong
   while looking right.

One more historical note: the artifacts then in `release/` corresponded to `73e75ed`.
They predate the sequential repair tree. Later changes include runtime code, so those
artifacts must be rebuilt rather than reused.

## 2026-12-12 — packaging, window and runtime closure (pre-hardening)

Environment: Windows, Node v24.18.0, pnpm 11.22.0, Electron 45.4.1 (bundled Node
24.22.3), TypeScript 5.9.3. This round closed the three items the previous one listed
as unverified: reaching a real packaged window, the storage runtime question, and the
"can this tree be packaged at all" question.

| # | Check | Command | Result |
|---|---|---|---|
| 1 | Compliance gate | `node scripts/compliance-check.mjs` | **PASS** — 205 files, 14 deps |
| 2 | Storage runtime, host | `node scripts/verify-runtime.mjs` | **PASS** — `node:sqlite` ok on Node 24.18.0 |
| 3 | Storage runtime, packaged Electron | same script | **PASS** — `node:sqlite` ok on Electron 45.4.1 / Node 24.22.3, round-trip insert+select |
| 4 | Behaviour tests | `node --test --test-isolation=none tests/*.test.ts` | **PASS** — **529 tests, 529 passed, 0 failed, 0 skipped**, 5.3 s |
| 5–8 | Core / renderer / desktop / **host** typecheck | four `tsc --noEmit` projects | **PASS** — the fourth (`tsconfig.electron.json`) covers `src/host`, which the previous gate never typechecked |
| 8 | Icon | `node scripts/verify-icon.mjs` | **PASS** — 512×512, 74 colours, 7 ICO entries |
| 9 | Desktop packaging | `pnpm run dist:dir` | **PASS** — `release/win-unpacked/Looma Desk.exe` **238 MB**, `app.asar` **1567 KB**, 7 s |
| 10 | Bundle integrity, strict | `LOOMA_VERIFY_REQUIRE_DISTRIBUTABLES=1 node scripts/verify-desktop-bundle.mjs` | **PASS** — 12/12 checks, no SKIPs |
| 11 | Packaged app boots its backend | `LOOMA_VERIFY_RUN_PACKAGED=1 …` | **PASS (historical smoke scope)** — `packaged true`, host + web server started, remote gateway off. The old output said “lifecycle started”; the pure lifecycle state machine was not an agent-process supervisor, and the current smoke path does not instantiate one |
| 12 | **Packaged window observed** | launched `Looma Desk.exe --no-sandbox`, read `%APPDATA%\looma-desk\startup.log` | **PASS** — pid alive, `MainWindowTitle = Looma Desk`, `Responding = True`; log: `window created` → `dom ready` → `did-finish-load http://127.0.0.1:52868/#looma-token=redacted` → `window shown` |
| 13 | Packaged backend answers | `GET http://127.0.0.1:<port>/api/health` | **PASS** — `200 {"ok":true}` on the ephemeral port the window loaded |
| 14 | Remote access, live | `node scripts/smoke-remote-live.mjs` | **PASS** — pairing, signed requests, revoke → `401 device was revoked` on the next call, audit 6 allowed / 1 denied |
| 15 | Phone flow, live | `node scripts/smoke-mobile-live.mjs` | **PASS** — `403 capability not granted` before the grant, `completed` after, 6 audit rows |
| 16 | Security behaviour, live | `node scripts/smoke-security-live.mjs` | **PASS** — pairing `403`×5 then `429`; local token 43 chars; trimming reported (186 of 1428 tokens) |
| 17 | Shipped artifacts | `sha256sum release/*` vs `release/SHA256SUMS.txt` | **PASS** — all three match |
| 18 | Similarity tool, both directions | `node scripts/similarity-check.mjs --against src` / `--against <unrelated>` | **PASS** — self-comparison flags every file verbatim; unrelated tree flags nothing |

### The packaged port is ephemeral, and inherited variables break the launch

Two things cost time here and are worth writing down:

- The packaged app binds an **ephemeral** port, not 4310 (4310 is the source-run
  default). The port is in the startup log line `did-finish-load`, which is also where
  the token is — `redacted` in the log, present in the loaded URL.
- This machine's shell exports `ELECTRON_RUN_AS_NODE=1` and a `NODE_EXTRA_CA_CERTS`
  path for unrelated tooling. With them set, the exe answers `bad option: --no-sandbox`
  and exits: it is running as plain Node, not Electron. `packaging/launch-compat.cmd`
  now clears both before launching, and so must any manual check.

### The gate had a hole: `src/host` was never typechecked

`verify` named "three typechecks" and meant core, renderer and desktop. `src/host`
(~3.5k lines, including the TLS gateway, the permission gate and the dispatch table)
appears in none of those three project files — it was only ever bundled by esbuild,
which does not typecheck. The fourth project (`tsconfig.electron.json`) does include
it, and it is now part of the gate. It passes; the point is that a compile error there
would previously have shipped.

`verify` also assumed `build/icon.png` already existed, although `build/` is
git-ignored and the icon is generated from code — so a fresh checkout failed at the
icon step. The gate now generates the icon before checking it, which is what made the
"clean tree is green" claim true rather than aspirational.

### Runtime closure
`node:sqlite` is not a soft dependency — the host will not start without it. It was
confirmed present in both runtimes that matter, so the risk is now a *documented
minimum* (Node 22.5+, Node 24 for this project) rather than an unknown. A source run on
an older Node now prints one actionable sentence and exits 78 (`EX_CONFIG`) instead of
a module-resolution trace: `src/host/preflight.ts` is imported before `app-host.ts` for
exactly that reason, and `tests/runtime-guard.test.ts` covers the message and the exit.

## 2026-12-11 — re-measured on the published tree

Environment: Windows, Node v24.18.0, pnpm 11.22.0, TypeScript 5.9.3, Vite 7.3.8.
This tree arrived as a copy without git history and without packaging output, so the
numbers below were measured from scratch and supersede earlier counts where they differ.

| # | Check | Command | Result |
|---|---|---|---|
| 1 | Compliance gate | `node scripts/compliance-check.mjs` | **PASS** — 199 files, 14 deps attested |
| 2 | Behaviour tests | `node --test --test-isolation=none tests/*.test.ts` | **PASS** — **522 tests, 522 passed, 0 failed, 0 skipped**, 5.5 s wall |
| 3 | Core typecheck | `tsc --noEmit -p tsconfig.base.json` | **PASS** |
| 4 | Renderer typecheck | `tsc --noEmit -p tsconfig.renderer.json` | **PASS** |
| 5 | Desktop typecheck | `tsc --noEmit -p tsconfig.desktop.json` | **PASS** |
| 6 | Icon | `pnpm run build:icon && node scripts/verify-icon.mjs` | **PASS** — 512×512, 74 sampled colours, ICO with 7 PNG entries |
| 7 | Renderer + main build from source | `pnpm run build:ui` / `pnpm run build:main` | **PASS** — 356 KB JS, 29.7 KB CSS, `main.cjs` 1173 KB |
| 8 | Bundle integrity | `node scripts/verify-desktop-bundle.mjs` | **PASS** — 7 pass, 3 SKIP (`release/win-unpacked` not built here), 3 distributables pass |
| 9 | Host boots and serves | `pnpm start`, then `GET /api/health` | **PASS** — HTTP 200 `{"ok":true}`, SQLite created, token-bearing URL printed |
| 10 | Full gate | `pnpm run verify` | **PASS** — exit 0 |
| 11 | Shipped artifacts | `sha256sum release/*` vs `release/SHA256SUMS.txt` | **PASS** — all three hashes match |
| 12 | Repository baseline | `git log` / `git status` | baseline commit `033d4d7`, 205 tracked files, working tree clean |

Two corrections to earlier sections:

- The 2026-12-07 section recorded 518 tests with 1 skipped. Re-run today: 522 tests,
  0 skipped. The suite grew; nothing is silently skipped.
- The packaged-app rows there (9, 11–14) were measured on the build machine, where
  `release/win-unpacked/` existed. This tree ships `-portable.exe`, `-x64.exe` and
  `-x64.zip` only, so those paths do not resolve here. `pnpm run dist:dir` recreates
  `release/win-unpacked/` on a machine that has the Electron binary installed.

A clean checkout could not pass this gate before today: `pnpm install` exited 1 with
`ERR_PNPM_IGNORED_BUILDS` (pnpm 10+ moved build-script approval to
`pnpm-workspace.yaml`), and `verify-desktop-bundle.mjs` scored an unbuilt
`release/win-unpacked/` as FAIL instead of SKIP. Both are fixed: `allowBuilds` is set
for `esbuild` and `electron-winstaller`, and the packaged-directory checks now follow
the same SKIP-unless-required policy as the distributables.

## 2026-12-07 — after the local API hardening

Measured on this working tree after the fixes described in
`docs/REVIEW.md` (local API token leak, Host/Origin validation, channel
allow-list, script-tag escaping, CSP, distributable gate).

| # | Check | Command | Result |
|---|---|---|---|
| 1 | Compliance gate | `node scripts/compliance-check.mjs` | **PASS** — 194 files, 14 deps attested |
| 2 | Core typecheck | `tsc --noEmit -p tsconfig.base.json` | **PASS** |
| 3 | Renderer typecheck | `tsc --noEmit -p tsconfig.renderer.json` | **PASS** |
| 4 | Desktop typecheck | `tsc --noEmit -p tsconfig.desktop.json` | **PASS** |
| 5 | Behaviour tests | `node --test --test-isolation=none tests/*.test.ts` | **PASS** — **518 tests, 517 passed, 1 skipped** (POSIX-only case on Windows), 12.2 s wall |
| 6 | Bundle integrity | `node scripts/verify-desktop-bundle.mjs` | **PASS** — 12 checks pass, NSIS reported SKIP (an unbuilt optional artifact is a SKIP, not a FAIL) |
| 7 | Icon | `node scripts/verify-icon.mjs` | **PASS** — 512x512 PNG, 74 sampled colours, ICO with 7 valid PNG entries |
| 8 | Desktop packaging | `electron-builder --win --dir` | **PASS** — `Looma Desk.exe` 238 MB, `app.asar` **1558 KB**, 19 files at top level |
| 9 | **Packaged app boots** | `LOOMA_VERIFY_RUN_PACKAGED=1 node scripts/verify-desktop-bundle.mjs` | **PASS** — `packaged true`, backend started from inside the asar, renderer served from `resources/renderer` |
| 10 | **Packaged token flow** | served `resources/renderer` through the real `WebServer` | **PASS** — document contains no token, renderer recovers it from the fragment, `looma:app.info` answers 200 |
| 11 | **Distributables built** | `electron-builder --win` / `--win nsis` | **PASS** — `zip` 147 MB, `portable` 106 MB, `nsis` 116 MB |
| 12 | **Distributed zip runs** | extracted the zip, ran `Looma Desk.exe` | **PASS** — `packaged true`, backend started, renderer served |
| 13 | **NSIS installer** | `installer /S /D=C:\looma-installed` then run | **PASS** — silent install exit 0, installed app opens a window and answers `/api/health` 200 |
| 14 | **Packaged app window** | ran `release/win-unpacked/Looma Desk.exe` | **PASS** — `MainWindowTitle = Looma Desk`, loopback `/api/health` 200, CSP nonce present, token absent from the document |
| 15 | **git state** | read via `dulwich` | **KNOWN** — HEAD `eff804ad7`; clean except one intended edit to `src/host/serve.ts` |

Rows 9 and 14 need `--no-sandbox` on this machine: Chromium's sandbox cannot
initialise here, which is the same limitation the compatibility launcher exists for.
It is not a defect in the app.

### The desktop session is interactive — earlier rounds were wrong

Two environment variables, left over in the shell during earlier work, made Electron
exit immediately or crash and were mistaken for "this machine has no usable desktop":

| Variable | Effect |
|---|---|
| `ELECTRON_RUN_AS_NODE=1` | `require('electron')` returns no `app`; dies with `Cannot read properties of undefined (reading 'disableHardwareAcceleration')` |
| `NODE_EXTRA_CA_CERTS` pointing at a missing file | OpenSSL warns and the process can exit before the first log line |

With both cleared, the packaged app creates a real window. Check the environment
before concluding the build is broken.

### Distributables need an ASCII output path

`nsis` and `portable` both work by executing the file they generate, and both fail
when the output directory contains non-ASCII characters — the checkout here is under
`D:\DSH工作区\`. Symptoms and the worked recipe are in `docs/SIGNING.md`.

| Output path | `nsis` | `portable` |
|---|---|---|
| `D:\DSH工作区\looma-desk\release` | fails, truncated 0.2 MB stub | NSIS Error dialog on launch |
| `C:\looma-release` / `C:\looma-portable-test` | PASS, 116.4 MB | runs, exit code 0 |

The `zip` target is unaffected: it only archives, never executes.



### Structure

`src/host/app-host.ts` is 704 lines. Its 47 channel arms live in
`src/host/handlers/`, one module per domain (app, conversation, knowledge, remote,
models, agents). A test asserts every channel in the contract has a handler, so the
split cannot silently drop one.


### A note on the environment

Two variables break an Electron launch and both can be left behind by other tooling
in the same shell:

| Variable | Effect |
|---|---|
| `ELECTRON_RUN_AS_NODE=1` | `require('electron')` returns no `app`, so startup dies with `Cannot read properties of undefined (reading 'disableHardwareAcceleration')` |
| `NODE_EXTRA_CA_CERTS` pointing at a missing file | OpenSSL warns and the packaged process can exit before any log is written |

Both are cleared before every launch recorded above. A silent exit with exit code 0
and no `startup.log` is the signature of one of them being set — check the
environment before suspecting the build.


The new `tests/local-api-surface.test.ts` (16 cases) covers each hardening item:
token never inlined into the document, token readable from the URL fragment and
redacted out of a logged URL, every exposed channel refusing an unauthenticated
call, unknown channel refused, foreign `Host` refused, foreign `Origin` refused, the
app's own origin still working, `</script>` escaped, the injected notice script
carrying the CSP nonce the header declares, CSP present, a second send after headers
not killing the server, no internals echoed on failure, and pairing codes drawn from
a confusion-free alphabet without repeats.

`tests/dispatch-table.test.ts` (4 cases) covers the handler split — every channel in
the contract has exactly one handler, duplicates are refused, an unknown channel
fails loudly, and only mutating channels trigger a save.

### The CSP and the injected script must agree

Reviewing this file turned up a regression the hardening pass had introduced:
`injectBootstrap()` writes an **inline** `<script>`, and the same pass set
`script-src 'self'` with no nonce. A browser refuses that, so the startup notice —
"the data folder was not writable, so state lives at D:/…", "the renderer sandbox is
disabled because it could not start" — was silently never shown. The HTML test passed
because the tag was present; nothing checked whether the policy permitted it.

Fixed with a per-document nonce (`randomBytes(16)`, fresh per response) emitted in the
`Content-Security-Policy` header and on the one script the server writes. Two tests
were added and both were mutation-verified: removing the nonce attribute fails with
`the notice script must be tagged with the nonce`, and restoring it passes.

`tests/sandbox-policy.test.ts` grew to 14 cases: the recorded-failure marker now
expires after `SANDBOX_MARKER_TTL_MS`, an undated marker is honoured once, a corrupt
timestamp is not trusted, and a future timestamp cannot hold a downgrade open. These
tests inject a fixed clock, because a wall-clock dependency here would start failing
on its own once real time crossed the TTL.

`tests/package-manager.test.ts` gained a case asserting that a found manager never
carries a "nothing was found" suggestion.

### Packaging verification detail

```
PASS  main bundle exists — 1042 KB
PASS  main bundle is CommonJS
PASS  electron stays external
PASS  main bundle is self-contained — no relative requires
PASS  renderer index exists
PASS  renderer references a bundle
PASS  renderer bundle is substantial — 249 KB
PASS  packaged executable exists — 238 MB
PASS  app.asar exists — 1314 KB
PASS  renderer shipped beside the asar
PASS  packaged app boots its backend — host + web server started
      (the historical output also said "lifecycle started"; no agent process was started)
      packaged        true
      remote gateway  off (correct: requires an explicit action)

RESULT: PASS
```

### How the packaged app was made to actually boot

Three problems had to be solved, each found by evidence rather than guessing:

1. **`ELECTRON_RUN_AS_NODE=1` in the environment** made `electron.exe` behave as
   plain Node, so `require('electron')` returned no app. Clearing it exposed the real
   errors.
2. **Electron's ESM loader does not export main-process classes** — importing
   `BrowserWindow` threw `does not provide an export named 'BrowserWindow'`, and the
   `electron/main` subpath is ESM-only. The main process is now bundled to CommonJS.
3. **Package bloat and missing dist in the asar** — fine-grained `files` globs proved
   unreliable here, and electron-builder always force-includes production
   dependencies. Bundling the main process into a single file and moving all packages
   to `devDependencies` dropped `app.asar` from 15.2 MB to **1.3 MB** with no
   `node_modules` and made the payload deterministic.

The self-check passes `--no-sandbox` because a confined session cannot start
Chromium's sandbox; an ordinary desktop does not need that flag.

## What M5 added over M4.5

1. **A real desktop application.** `electron-builder` produces a Windows
   `Looma Desk.exe` with the renderer and main process inside `app.asar`, plus a
   per-user installer target (NSIS) configured.
2. **Electron main process** — window, tray, single-instance lock, external links
   opened in the system browser, per-user data directory, graceful save on quit, and
   desktop-only IPC for starting the remote gateway and minting a pairing QR.
3. **Secure gateway wired in** — `pnpm start:remote` starts TLS on `0.0.0.0`,
   generates or reuses the device identity and certificate, and prints the pairing
   code, URL, certificate fingerprint and device fingerprint.
4. **QR pairing** — a scanner-verified library (`qrcode`, MIT) encodes the offer;
   the SVG is written for the desktop to display.
5. **Bundle verifier** — `scripts/verify-desktop-bundle.mjs` checks the packaged
   artefact without needing a display.

## What M6 added over M5

1. **Phone UI.** A mobile-first surface (`/m`) served by the TLS gateway from the same
   origin it talks to, so pairing needs no CORS and no second server. Tabs: inbox,
   agents, usage, settings; a read-only device is told so plainly and its composer is
   replaced with an explanation.
2. **Browser device identity.** Ed25519 keys via WebCrypto, with the protocol
   transcripts and digests byte-identical to the desktop implementation. Verified by
   signing in WebCrypto and verifying with `node:crypto`.
3. **Pairing QR on the desktop.** The Remote pane can now enable remote access and
   display a QR plus the single-use code, the phone URL and the fingerprint to compare.
4. **Original application icon.** Generated from code (`scripts/make-icon.mjs`) as a
   rounded tile with three ascending bars and an accent dot; pixel-verified by
   decoding the PNG back, and wired into the Windows/Linux/macOS targets.

### Flakiness note

The suite was run four consecutive times and passed 137/137 each time, but one run
lost two tests while a packaged-Electron self-check was still shutting down in the
background. Those tests bind ephemeral ports and drive real TLS, so a lingering
Electron process can transiently collide. Run `pnpm test` on an idle machine, or wait
for the packaged check to exit, before treating a single failure as a regression.

## What M7 added over M6

1. **Distributable artefacts.** `pnpm run dist` produces a portable single-file
   executable (106 MB) and a zip (147 MB). Both were extracted/launched and confirmed
   to boot the real backend.
2. **Signing runbook.** `docs/SIGNING.md` documents the Windows, macOS and Linux
   paths, verification commands, and the practices that matter (never commit keys,
   sign in CI, timestamp, publish hashes).
3. **Honest NSIS position.** The NSIS target is configured and reachable with
   `pnpm run dist:nsis`, but building it requires running the generated installer once
   to extract its uninstaller, which needs an interactive desktop to answer UAC. The
   verifier reports it as `SKIP` unless `LOOMA_VERIFY_REQUIRE_NSIS=1`.

## What the round controls and backup added (2026-11-30)

Two rendered controls did nothing when pressed, and the only export path said
"nothing to export" whatever the workspace held. Both are now wired, and each claim
below is a test rather than an observation.

| Claim | Evidence |
|---|---|
| Retry re-asks the question that produced *that* reply, not the newest one | `round-controls.test.ts` — two rounds, `triggerMessageFor` returns `first` for the first reply |
| Retry actually runs inference again | `round-controls.test.ts` — the event id differs from the original and from a second retry; the host replays a seen id without new work |
| Stop needs a second press, and the window expires | `round-controls.test.ts` — arm → fire inside 4 s; 8 s later it re-arms; a different conversation does not arm it |
| Stop reaches the host with the right shape | `round-controls.test.ts` — `groupStop` called with `{ groupId }`, prior error cleared |
| A refresh reads every timeline concurrently | `round-controls.test.ts` — `maxInFlight` is 3 with 3 groups; the serial version peaked at 1 |
| Export writes a real file and reports its path | `backup.test.ts` — file on disk equals the returned document, no `.part` left behind |
| Two exports in one second both survive | `backup.test.ts` — `…-120000.json` then `…-120000-2.json`, both listed |
| An empty workspace is refused, not saved as an empty file | `backup.test.ts` — `ok:false`, `reason:'empty'`, no `backups/` directory created |
| A stored API key never leaves | `backup.test.ts` — key set through `credential.set`, absent from the archive; provider `credentialRef` kept, `headers` dropped |
| The export is local only | `backup.test.ts` — `backup.export` is absent from `CHANNEL_CAPABILITY` in **both** gateways |
| A key survives a restart, and is described truthfully | `credentials.test.ts` — same codec → `refs:['default']`, `persistent:true`; a different key yields nothing rather than garbage |
| A key with nowhere safe to be sealed is not silently lost | `credentials.test.ts` — an unavailable codec leaves `persistent:false`, keeps the value usable this session, writes no empty entry, and preserves entries an earlier keystore sealed |
| Deleting a provider releases its key, unless another provider shares it | `credentials.test.ts` — `releasedCredentialRef` is reported; a shared ref survives |
| Every deletion reaches the database | `persistence.test.ts` — `LocalDatabase.delete` aliases `remove`, so the writer's delete pass is no longer a no-op |

Live process check (headless `serve.ts`, real HTTP, real local token):

```
app.info          {"name":"Looma Desk","version":"0.5.0","localOnly":true}
agent.create      ok
backup.export →   200 ok=true  path=…\backups\looma-desk-backup-20261130-232403.json
run-round →       200 (2 agents, 1 human message + replies)
backup.export →   200 ok=true  path=…\backups\looma-desk-backup-20261130-232403-2.json
                  counts {"agents":2,"groups":1,"messages":3,…}  document 4359 bytes
```

## Known gaps (honestly reported, deferred)

### Live remote verification detail

A simulated phone completed the whole remote path against a real TLS listener:

```
transport            https://127.0.0.1:51561, self-signed, cert A9 fingerprint
device identity      8B66-E0A9-16C5-D480   (pinned by the phone)
paired               dev-…-8
session              30 min lifetime
read agents          2 (Writer, Coder)
read groups / log    1 group, 3 messages
write before grant   403 "capability not granted"
grant group.send     → write succeeds, round completed
after revoke         401 "device was revoked"   (immediate)
audit                7 records: 6 allowed, 1 denied
                     capabilities: device.pair, roster.read, group.read,
                                   group.send, device.revoke
```

### Live model verification detail

The smoke run configured a provider over the HTTP API, probed it, bound one agent to
it and left another on the mock, then ran a round:

```
provider price resolved      Live Fake · $0.15/M in · $0.6/M out
probe                        ok
round                        completed, 3 messages
real agent answer            "LIVE MODEL ANSWER from the provider"
mock agent still works       yes
real message usage           500 in / 120 out / $0.000147
ledger total                 540 in / 144 out / $0.002147
provider HTTP calls          2   (1 probe + 1 turn; the mock agent made none)
```

Cost was re-derived by hand and matches exactly:
`500 × 0.15/1e6 + 120 × 0.60/1e6 = 0.000075 + 0.000072 = 0.000147`.

## Test coverage by specification section

| Spec | Test file | Tests | Key invariants proven |
|---|---|---|---|
| F0 shell / lifecycle | `shell-lifecycle.test.ts` | 5 | ready after retries, bounded degradation, restart budget, runtime bundle retains MIT notice, contiguous migration plan |
| F1 multi-agent | `roster.test.ts` | 5 | unique names, legal state transitions, concurrent active agents, export/import, archive frees name |
| F2 group chat | `group-engine.test.ts` | 10 | 2–6 agents, one turn per member by default, **idempotent replay**, **hard budget stop before inference**, turn cap, timeout, cancel, export/restore, mention policy, mentions-only context |
| F3 skills | `skills.test.ts` | 5 | frontmatter parsing, named rejection reasons, version history + provenance, scoped bindings, skills are data not compiled code |
| F4 memory | `memory.test.ts` | 6 | cross-conversation retrieval, forget everywhere, injection log, token budget, scope isolation + expiry, clear/export |
| F5 remote access | `remote.test.ts` | 8 | off by default, single-use + expiring pairing code, read-only baseline, send denied and audited, time-limited input control, immediate revocation, emergency disconnect all, full audit log |
| F5 loopback gateway (retired) | — | — | The M2 `LocalGateway` was dead code: nothing imported it, its `/invoke` did not verify signatures, and its `/pair` registered a placeholder key. Removed in the hardening pass; its coverage was already superseded by `secure-gateway.test.ts` |
| §9 cost safety | `budget.test.ts` | 4 | token cap, cost cap, hard-stop reset, aggregate summary |
| persistence | `persistence.test.ts` | 5 | real SQLite file, idempotent migrations, every table exists, JSON round-trip, unknown table rejected |
| application host | `app-host.test.ts` | 5 | typed dispatch, full workflow, save/restore, headless smoke, auditable pairing |
| **renderer view-models** | `renderer-viewmodel.test.ts` | 16 | formatting vocabulary, timeline projection, reply quoting, round splitting, search, **composer never loses a draft**, **retry reuses the idempotency key**, remote console posture |
| **durability** | `durability.test.ts` | 4 | **mutations survive a non-graceful exit**, full round durable per mutation, replay not duplicated after restore, budget stop enforced across restart |
| **model client + pricing** | `model-integration.test.ts` | 14 | real HTTP to fake OpenAI/Anthropic endpoints, protocol-specific auth and body shape, 401 not retried, 429 retried once, non-JSON rejected, **missing key fails before any network call**, probe is cheap, adapter injects persona/skills/memory |
| **model end-to-end** | `model-e2e.test.ts` | 3 | provider→model→bind→round over the host API, real answer with exact cost, config survives restart while the key does not, auth failure blocks the turn instead of crashing |
| **remote hardening** | `secure-gateway.test.ts` | 15 | TLS cert generation/caching/regeneration, handshake single-use, wrong-key rejection, **server-key substitution refused**, nonce replay refused, stale/tampered/unknown-device refused, pairing-offer validation, gateway refuses to listen when off, full TLS pairing→handshake→signed invoke, unpaired phone refused, **revocation kills the live session**, unsigned request refused, other-device signature refused, wrong code refused, emergency disable |
| **round controls** | `round-controls.test.ts` | 12 | the reply's own question is the retry trigger, second-press stop with an expiring window, `groupStop` payload, **retry uses a fresh event id**, concurrent timeline reads, and the three export sentences (written / ready / empty) |
| **backup** | `backup.test.ts` | 12 | provider headers and in-URL credentials removed by construction, counts, sortable filenames, **same-second exports do not overwrite**, empty workspace refused, stored key absent from the archive, channel absent from both gateways |

Total: **82 tests, 82 passing** — a historical count from the first three milestones. The current repair-tree result is **633/633**, recorded in the section at the top of this file; the table above is kept as history, not as the present state.

## What M3 added over M2

1. **A real UI** — six panes (conversations, agents, skills, memory, remote, usage)
   built from one primitive set, reading a token-only stylesheet.
2. **A tested view-model layer** — formatting, timeline projection, composer state
   machine and remote console are pure functions with 16 dedicated tests, so the
   real logic is verified without a browser.
3. **A working build** — Vite produces a 248 KB bundle served by the host; the same
   renderer runs in the Electron window and in a browser tab.
4. **Live HTTP end-to-end** — the API was driven with real `fetch` calls, proving
   the full stack rather than mocking it.
5. **Durability** — every mutating channel now writes to SQLite before returning.

## Bugs found and fixed during verification

| # | Bug | Fix |
|---|---|---|
| 1 | Replayed `eventId` still triggered inference | `runRound` short-circuits before any adapter call |
| 2 | Unrelated memories injected via `importance` | zero keyword overlap scores 0 |
| 3 | Test helper shadowing | renamed to `makeEngine` |
| 4 | `electron-builder@^27` did not exist | versions re-pinned from the registry |
| 5 | Compliance gate caught upstream identifiers in its own docs | neutral wording |
| 6 | Default group turn cap produced 7 messages for 3 members | default is one turn per member |
| 7 | `appliedVersions()` threw on a fresh database | returns `[]` when the table is absent |
| 8 | Headless smoke reopened a fresh in-memory DB | uses the resolved path |
| 9 | Pairing and revocation were not audited | added `device.pair` / `device.revoke` |
| 10 | `StatementResultingChanges.changes` is `number \| bigint` | wrapped in `Number()` |
| 11 | **State was saved only on graceful shutdown — a force-kill lost everything** | mutations persist before the response returns |
| 12 | pnpm junction resolution failed on a non-ASCII path | `--node-linker=hoisted` documented in README |
| 13 | Vite bundle failed: `rollup` and `picomatch` unresolvable | hoisted install fixed the virtual-store layout |
| 14 | pnpm store location drifted between runs (`ERR_PNPM_UNEXPECTED_STORE`) | pinned with `--store-dir` |

## What M4 added over M3

1. **Real model integration** — a `ChatClient` speaking `openai-chat` and
   `anthropic-messages` over `fetch`, a provider/model registry with a price table,
   in-memory credential storage, a real `AgentAdapter`, and a routing adapter so
   unbound agents keep using the offline mock.
2. **Cost from real usage** — token counts come from the provider response; cost is
   derived from a declared price table, and unknown models report "price unknown"
   instead of guessing.
3. **Device identity cryptography** — Ed25519 identities, a three-message mutual
   challenge-response, and per-request signatures with nonce and timestamp
   (replay-protected). Implemented with `node:crypto` only.
4. **Models pane** — configure providers, store keys, add models, probe endpoints,
   and bind agents to models from the UI.

## What M4.5 added over M4

1. **The crypto is now wired in.** `SecureGateway` serves real TLS, runs the mutual
   challenge-response before issuing a session, and verifies a per-request signature
   with replay protection on every call.
2. **TLS material management** — a self-signed certificate is generated on first use,
   cached, and regenerated automatically when a newly required host name or LAN
   address is not covered. The private key is written owner-only.
3. **QR pairing payload** — `buildPairingOffer` / `parsePairingOffer` carry the URL,
   the transport fingerprint, the device identity key and the one-time code.
4. **Phone-side client** (`PhoneClient`) — the exact code the mobile UI will run:
   pins the computer identity, proves its own key, then signs each request. Tested in
   Node against the real gateway.
5. **Narrow remote surface** — the remote channel map is deliberately smaller than
   the local one; a probe of an unexposed channel is refused *and audited*.

## What M6 added over M5

1. **Phone UI.** A mobile-first surface (`/m`) served by the TLS gateway from the same
   origin it talks to, so pairing needs no CORS and no second server. Tabs: inbox,
   agents, usage, settings; a read-only device is told so plainly and its composer is
   replaced with an explanation.
2. **Browser device identity.** Ed25519 keys via WebCrypto, with the protocol
   transcripts and digests byte-identical to the desktop implementation. Verified by
   signing in WebCrypto and verifying with `node:crypto`.
3. **Pairing QR on the desktop.** The Remote pane can now enable remote access and
   display a QR plus the single-use code, the phone URL and the fingerprint to compare.
4. **Original application icon.** Generated from code (`scripts/make-icon.mjs`) as a
   rounded tile with three ascending bars and an accent dot; pixel-verified by
   decoding the PNG back, and wired into the Windows/Linux/macOS targets.

### Flakiness note

The suite was run four consecutive times and passed 137/137 each time, but one run
lost two tests while a packaged-Electron self-check was still shutting down in the
background. Those tests bind ephemeral ports and drive real TLS, so a lingering
Electron process can transiently collide. Run `pnpm test` on an idle machine, or wait
for the packaged check to exit, before treating a single failure as a regression.

## What M7 added over M6

1. **Distributable artefacts.** `pnpm run dist` produces a portable single-file
   executable (106 MB) and a zip (147 MB). Both were extracted/launched and confirmed
   to boot the real backend.
2. **Signing runbook.** `docs/SIGNING.md` documents the Windows, macOS and Linux
   paths, verification commands, and the practices that matter (never commit keys,
   sign in CI, timestamp, publish hashes).
3. **Honest NSIS position.** The NSIS target is configured and reachable with
   `pnpm run dist:nsis`, but building it requires running the generated installer once
   to extract its uninstaller, which needs an interactive desktop to answer UAC. The
   verifier reports it as `SKIP` unless `LOOMA_VERIFY_REQUIRE_NSIS=1`.

## Known gaps (as of the 2026-12-12 hardening pass)

- **The phone UI has not been used on a physical phone.** The protocol, the same-origin
  `/m` shell, browser cryptography, the grant path and revocation are all covered by
  `tests/mobile-e2e.test.ts` and `scripts/smoke-mobile-live.mjs`; the touch interface
  and a real device are not.
- **No code signing certificate.** Builds are unsigned and SmartScreen warns; the
  runbook is in `docs/SIGNING.md`.
- **The NSIS target needs an interactive desktop** to answer UAC while extracting its
  uninstaller. `zip` and `portable` are the default artifacts; `pnpm run dist:nsis`
  builds the installer on a normal desktop from an ASCII-only output path.
- **macOS and Linux packaging targets are configured but unexercised.** Windows is the
  only platform that has been built and run.
- **Installed agent CLIs are not an inference backend.** The store installs and updates
  external CLIs; a conversation turn is served by the API model bound in **Models**.
  This is a product boundary, not a defect being hidden.
- **Remote budget changes remain unreachable.** `group.update-budget` requires
  `approval.resolve`, and the desktop grants only `group.send`, so a phone can send but
  cannot raise a cap. That is the intended default; a deliberate approval surface is
  not built.
- **Clean-room legal items are outside this tree.** Trademark clearance, counsel review
  and an independent similarity run need material the repository deliberately does not
  contain. `docs/compliance/EVIDENCE.md` marks them as unverifiable here.
- **The first three milestones' records below are historical.** Where a number differs
  from the section at the top of this file, the top section is the current measurement.
