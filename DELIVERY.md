# Handover

What this is, how to run it, what has been verified, and what is honestly not done.

- **Product:** Looma Desk — a local-first desktop control plane for a team of AI agents.

- **2026-12-28/29 audit-fix and 0.8.x pass (0.7.6–0.8.2;
  `package.json`/`APP_VERSION` 0.8.2):** 0.7.6 closes the 2026-12-28
  security audit (private sandbox workdirs, updater installer in app data
  re-verified before install, MCP HTTP hardening, write-named tool approval,
  looma-node 0.1.1 symlink fix). 0.7.7–0.7.9: Windows renderer sandbox off
  by default, wide conversation pane, simulated-human test fixes, manual
  update check always reports back. 0.7.10 flips the Electron `RunAsNode`
  fuse off (plus `NODE_OPTIONS`/inspect fuses) so an inherited
  `ELECTRON_RUN_AS_NODE=1` cannot turn a double-click into a silent Node
  exit; 0.7.11 discovers updates via the github.com `releases/latest`
  redirect, with the GitHub API only as fallback. 0.8.0 is the
  single-sidebar shell (navigation and the conversation list in one
  264px sidebar, ZCode/DSH/WorkBuddy style). 0.8.1 verifies the fuses in
  the shipped exe, gives the NSIS installer an install-directory page
  (assisted, still per-user), and adds launch tracing. 0.8.2 fixes the
  tab bar scrolling the page body on re-render and seeds a default
  **Hermes** agent on first launch (unbound, offline mock until a model
  is bound; Nous Research's Hermes Agent is listed in the Agent Store as
  a manual MIT entry — looma does not bundle its installer or a model
  key). **Honest launch status:** on the maintainer's Windows machine,
  double-clicking the installed app still does not reliably open a
  window; the shipped `Start Looma Desk (compatibility).cmd` launcher
  works, and since 0.8.1 `startup.log` records each launch step so the
  failure point is visible. Installers remain unsigned.
- **2026-12-27 remote-node and in-client-update pass (published v0.7.0–v0.7.5;
  `package.json`/`APP_VERSION` 0.7.5):** v0.7.0 ships **looma-node**, a
  zero-dependency daemon under `node/` that turns an always-on machine into a
  governable remote MCP node (Streamable HTTP, Bearer-token auth, optional IP
  allowlist, JSONL audit with hashed parameters, tool groups off by default
  except `system`), plus an add-node wizard in the client; `pnpm run
  package:node` builds the deterministic `looma-node-<version>.tar.gz`.
  v0.7.1 adds **in-client updates**: the client checks GitHub Releases,
  downloads the installer, verifies it against the release `SHA256SUMS.txt`,
  and installs only after explicit confirmation — never silently; v0.7.3
  routes update traffic through Electron's Chromium network stack so the
  system proxy applies. v0.7.2/v0.7.4 restyle the conversation pane
  full-pane, agent-client style; v0.7.5 replaces the native menu bar with a
  left-rail app menu. Behaviour suite at 0.7.5: 1185 tests (1181 passing,
  0 failed, 4 skipped on the release machine). **All published 0.7.x
  installers are unsigned** (see §5). Real-device status is recorded in
  [VERIFICATION.md](VERIFICATION.md): the Le Max2 node loop was verified on
  hardware; the 0.7.4/0.7.5 visuals and the node's `files`/`schedule`/`ha`
  tool groups were not yet human-verified when this was written.

- **2026-12-22 plugin/MCP trust-boundary pass (unreleased, version 0.6.0 in
  `package.json`/`APP_VERSION`; the published GitHub Release is still v0.5.5):**
  MCP tool access is default-deny per agent (breaking: agents that relied on
  empty-allowed-means-everything must be re-granted in the MCP pane), destructive
  tool calls wait for human approval, approved plugin/MCP binaries are SHA-256
  hash-pinned, manifest env values are sealed in the credential store and never
  reach the renderer, every tool call attempt is audit-logged with hashed
  arguments, cancellation propagates into tool sessions, stopping kills the
  whole process tree, and each server/plugin has an opt-in OS sandbox
  (bubblewrap/Seatbelt/AppContainer helper).
  221 source files · 87 test files · 1105 tests (1098 passing, 7 skipped on
  Linux; the Windows-only paths skip there) · compliance scan 382 files ·
  quality gate 385 files, 0 recorded debt. See `docs/SECURITY.md`
  "Plugins and MCP servers".
- **Repository:** repair pass on branch `main`. The source of the current artifacts is the
  commit that contains this file (`git rev-parse HEAD`); it carries the Orca-inspired work:
  task ownership and dispatch, provider session resume with a status line, worktree
  read-only change views, an out-of-process plugin protocol, scheduled and webhook
  triggers, and visible 429 rate windows, together with context compaction, native
  notifications, worktree isolation, streaming output and provider failover. It follows
  live agent activity, archive hardening, private-runtime pinning for pnpm/yarn and build
  provenance, after `21a505c`, `93a50ee` (UI probe fixes), `9e46c98` (local API) and
  `5e826dd` (sequential repair). The 2026-12-14 re-review hardened these capabilities
  (worktree symlink refusal and read-only git flags, restore validation, folded reset
  headers, shared plugin error class). A 2026-12-17 pass adds MCP tool servers (stdio
  manifest, per-call process isolation, filtered environment, Windows `.cmd`/`.bat`
  launch through `cmd.exe` with metacharacter refusal), a task board panel with
  dependencies, dispatch attempts and escalation, memory management (edit, scoped clear,
  export, expired-record pruning on restore/save/turns, multi-scope recall audit) and
  hardened task input validation, and the 2026-12-20 defect pass validates host payload
  fields (400 with the field name instead of 500), forwards the full group turn policy on
  create, defaults an unset host agent, and rejects non-boolean trigger flags. The
  2026-12-20 versioning pass bumps the release to 0.5.1, tags it locally instead of
  reusing the stale `v0.5.0` tag, makes the headless host, the MCP client and
  `package.json` report one version, and fixes the MCP shim test on non-ASCII Windows
  paths. The 2026-12-20 polish pass classifies `HostError` centrally (so every HTTP
  surface answers it with a generic 400), clears the last recorded quality debt (the
  ratchet baseline now records zero files), and adds scheduler, agent-channel and task
  channel tests. The 2026-12-20 audit-repair pass isolates provider credentials, makes
  budget caps route-aware, wires skill binding/injection and MCP tool calling, exposes
  agent/group CRUD, makes task and trigger semantics durable, hardens pairing and local
  processes, and restores the hidden-renderer CDP gate. The 2026-12-20 release pass
  repairs two UTF-8 BOMs and mojibake left in workflow/test files, bumps the version to
  0.5.3 and republishes the artifacts from a clean commit. The 2026-12-21
  optimization-and-release pass splits the five largest modules (`main.ts`,
  `app-host.ts`, `group-engine.ts`, `ModelsPanel.tsx`, `GroupPanel.tsx`) into focused
  units, bumps the version to 0.5.4 and rebuilds the artifacts from a clean commit; the
  NSIS/portable output path was redirected to an ASCII directory
  (`C:/looma-release`) for this non-ASCII checkout and copied into `release/`.
  The 2026-12-22 pass normalises GitHub's dotted release asset names so the update
  prompt opens the direct installer, prepares optional SignPath Foundation signing
  material, stops electron-builder writing unused `latest.yml`/`*.blockmap` metadata
  (`publish: null`, `nsis.differentialPackage: false`), and makes the bundle gate
  reject stray updater metadata. The 2026-12-22 release pass bumps the version to
  0.5.5, and its GitHub Actions Release run published the three distributables,
  `SHA256SUMS.txt` and `sbom.cdx.json` from the tagged clean commit. Rebuild and
  release only from a clean commit. 366 files scanned by the compliance gate.
- **Code:** 216 source files · 82 test files.
- **Tests:** 1071 run, 1071 passing, 0 failed, 0 skipped, 0 cancelled, 0 todo (2026-12-22;
  superseded by the 0.7.5 counts at the top) ·
  five TypeScript projects typecheck clean (`base`, `renderer`, `desktop`, `electron`/host,
  and `node` for the two ESM entry points).
- **Runtime:** state needs `node:sqlite` — Node 24 for source runs, Electron 45.4.1
  (Node 24.22.3) for the desktop app; `node scripts/verify-runtime.mjs` proves both.
- **Compliance:** `docs/compliance/EVIDENCE.md` maps every claim to the command that
  reproduces it; the legal items that remain are listed there too.
- **Artifacts:** GitHub Release `v0.5.5` was published on 2026-12-22 by Release run
  `51043790084` from tagged commit `4366379`, with the three Windows distributables,
  `SHA256SUMS.txt` and `sbom.cdx.json` attached. The earlier `v0.5.4` release was
  built from `5962bc0`; the local `release/` folder still holds that 0.5.4 rebuild from
  2026-12-21 until a local `pnpm run dist:release` replaces it. `dist:release` refuses a
  dirty tree and records the commit/tree in `dist/build-info.json`; the release workflow
  runs `verify-release.mjs --provenance` right after building (and `verify:release`
  runs it by default), comparing that record with HEAD and proving the zip's
  build-info and `app.asar` are byte-identical to the unpacked tree. The distributables are still **unsigned**. The
  keyless `verify:live` suite passed again on 2026-12-22 and the real-provider
  `verify:live:real` check passed on the 2026-12-14 tree; a physical phone is still
  untested. The authoritative hashes for a published release are the `SHA256SUMS.txt`
  attached to that GitHub Release; local rebuilds produce their own
  `release/SHA256SUMS.txt` from the actual bytes and are intentionally not copied into
  this tracked document.

---

## 1. Run it

### Use the current source build

```sh
pnpm install --frozen-lockfile
pnpm run build:ui
pnpm start                 # browser UI at http://127.0.0.1:4310
pnpm start:remote          # also starts the TLS remote gateway + pairing code
```

For the desktop shell, `pnpm run desktop` builds the renderer and main process, then
launches Electron. Use `packaging/launch-compat.cmd` on the reference Windows machine to
clear inherited `ELECTRON_RUN_AS_NODE=1` and stale certificate variables first.

Running `pnpm run dist:release` from a clean checkout produces the three
distributables for the current `package.json` version (`Looma Desk-<version>-x64.exe`,
`Looma Desk-<version>-portable.exe`, `Looma Desk-<version>-x64.zip`) and
`release/SHA256SUMS.txt` is regenerated from those bytes; the published equivalents
plus their checksums are attached to the matching GitHub Release. The local `release/`
folder is git-ignored build output and may still contain an earlier version until you
rebuild. On a checkout whose path contains non-ASCII characters, direct NSIS/portable
output fails; follow the `eb-ascii.yml` recipe in [docs/SIGNING.md](docs/SIGNING.md) to
build with an ASCII output directory (for example `C:/looma-release`) and copy the
output into `release/`.
`dist:release` writes `dist/build-info.json`, embeds it in the asar and `resources/`,
and `verify:release` compares it with HEAD plus the zip's `app.asar` bytes. The freshly
built unpacked tree is smoke-probed, and boot probes for the ZIP, portable and silently
installed NSIS artifacts are recorded with the release in `VERIFICATION.md`.
`release/win-unpacked/` is intermediate, git-ignored build output, not a deliverable.

The authoritative SHA-256 values are generated from the bytes actually produced:

```sh
node scripts/checksum-release.mjs --require-all
# see release/SHA256SUMS.txt
```

Rebuilding the same commit produces different bytes and therefore different hashes — the
manifest that ships is always the one regenerated from the artifacts actually uploaded.

Your data lives in `%APPDATA%\Looma Desk\data\state.sqlite`.

### Build and verify the repaired artifacts

```sh
pnpm run verify            # compliance, docs, runtime, quality, golden journey, tests with
                           # coverage thresholds (85/75/80) enforced, looma-node packaging
                           # dry run, 5 typechecks, icon
pnpm run verify:source     # verify + compiled bundles
pnpm run dist:release      # clean build: NSIS + portable .exe + .zip
node scripts/checksum-release.mjs --require-all
pnpm run verify:release    # clean git checkout + exact artifacts + strict bundle/checksum gates
pnpm run verify:live       # keyless live model, remote and phone protocol checks
# real provider: values come from the environment; never commit the key
LOOMA_LIVE_API_KEY=... LOOMA_LIVE_BASE_URL=... LOOMA_LIVE_MODEL=... pnpm run verify:live:real
```

`verify:release` deliberately refuses a dirty checkout. Commit only the intended repair
files first; do not weaken the gate or include local state and secrets. `dist:release`
executes generated Windows stubs, so NSIS and portable targets need an interactive desktop
and an ASCII-only output path.

---

## 2. What it does

| Area | Capability |
|---|---|
| **Agents** | Create a roster; each agent has a name, persona, model binding, budget and state. States are enforced by a transition table, not free strings. |
| **Conversations** | Groups of 2–6 agents plus you. Four turn policies (round-robin, mention, host, bounded relay). Sends are idempotent by event id, so a retry never duplicates a message or pays twice. |
| **Budgets** | Hard stop before inference starts, checked against the projected cost — a limit cannot be exceeded by one expensive call. |
| **Skills** | Markdown + metadata documents; version history with content hashes; scoped to global, one agent, or one group. Skills are data, never compiled in. |
| **Memory** | Four scopes (session, long-term, persona, shared), relevance + time-decay retrieval under a token budget, multi-scope recall with an audit log of what entered which conversation, edit/forget/scoped clear/export from the panel, and expiry pruning on restore, save and turns while the panel can still filter active vs expired records. |
| **Tasks** | Per-group work tasks with optional owner, dependencies, dispatch attempts, completion/block/unblock and escalation to a person after repeated failures; the board survives restarts and exposes a task panel. |
| **MCP tools** | Install, enable, remove and inspect stdio MCP servers from a JSON manifest; list and call their tools from the MCP panel. Each operation runs one short-lived process with a filtered environment, bounded output and a timeout; Windows `.cmd`/`.bat` shims launch through `cmd.exe` and refuse arguments cmd.exe could reinterpret. |
| **Models** | Any OpenAI-compatible or Anthropic-compatible endpoint. Per-agent binding; cost comes from the provider's own token counts. The agent store is separate and is not an inference backend. |
| **Remote** | A phone pairs over TLS with a single-use code, proves pinned Ed25519 identities in a mutual handshake, then signs every request. Capabilities are granted per device; revocation takes effect on the next request. |
| **Remote nodes** | looma-node (`node/`, packaged by `pnpm run package:node`) turns an always-on machine into a remote MCP node the same default-deny, approval and audit rules govern. Bearer-token auth, optional IP allowlist, tool groups (`system` on; `files` root-confined, `schedule` allowlist-only, `ha`) off unless enabled. No TLS in the daemon — LAN/VPN only. |
| **Updates** | In-client since 0.7.1: check GitHub Releases once after launch (can be turned off) via the github.com `releases/latest` redirect, GitHub API only as fallback (0.7.11); download the installer, verify its SHA-256 against the release `SHA256SUMS.txt`, install only on explicit confirmation. Never silent, never self-installing; update traffic uses Chromium's network stack (0.7.3) so the system proxy applies, with a manual-download fallback link. |
| **Durability** | Mutations commit to SQLite before success is reported. Failed transactions do not advance the incremental writer's seen/live state, so changed rows and deletions remain pending for retry. |
| **Control** | A running round can be stopped or retried from the conversation UI. Retry re-asks that reply's own question under a fresh event id, so inference really runs again. |
| **Backup** | Settings → 导出数据 writes a plain-JSON archive of local state to `backups/`. Credentials, provider header values and the keystore file are excluded by construction; a paired phone cannot request it. |
| **Interface** | Chinese and English, eleven panes in a single-sidebar shell (0.8.0: navigation plus the conversation list in one sidebar), shared desktop/mobile view-models, pane-entry loading, visible asynchronous failures, and draft-safe saving. First launch seeds one unbound Hermes agent (0.8.2). |

---

## 3. How it is built

```
renderer (React)  ──── HTTP /api/invoke ─────────────► AppHost.dispatch
                                                          │
   ┌──────────────┬──────────────┬──────────────┬─────────┴────────┐
   Roster        GroupEngine    Skills        Memory        BudgetLedger
   └──────────────┴──────────────┴──────────────┴──────────────────┘
                          │  SQLite (node:sqlite)
                          │
                     AgentAdapter ──► real model client  (or offline mock)
```

The single `dispatch` function is the business boundary. The desktop window and browser
UI reach it through the authenticated loopback API; the phone reaches a narrower
capability map through the TLS gateway. The main process is bundled to CommonJS and
packaged without `node_modules`.

---

## 4. What was verified, and how

The source gate was last fully verified on 2026-12-21 with Node v26.12.1, and the
2026-12-22 delta (release metadata cleanup, gate tests, docs) was re-run with Node
v26.13.1 on Windows: 1071/1071 tests, five typechecks, compliance, doc-lint, quality
gate and golden journey all pass. Commands and dated evidence are in
[VERIFICATION.md](VERIFICATION.md).

| Claim | Current evidence |
|---|---|
| Source gate | `pnpm run verify` with Node v26.12.1 on 2026-12-21 — **PASS**: compliance over 365 files / 15 declared dependencies / 8 built-in agent catalog entries; runtime; 1069/1069 tests; five typechecks; icon. 2026-12-22 re-run with Node v26.13.1: compliance over 366 files, 1071/1071 tests, five typechecks, doc-lint, quality gate and golden journey PASS |
| Behaviour suite | **1071/1071 passed**, 0 failed/skipped/cancelled/todo on 2026-12-22; coverage 95.04% lines / 84.73% branches / 92.09% functions on the 2026-12-21 run (thresholds 85/75/80) |
| Module split | The five largest modules were split into focused units without changing public exports or behaviour: `src/shell/main.ts` 770 → 541 lines (+ `main-markers.ts`, `main-integrations.ts`, `update-prompt.ts`), `src/host/app-host.ts` 892 → 606 (+ `host-config.ts`, `host-tools.ts`, `host-pricing.ts`, `host-bootstrap.ts`, `host-tasks.ts`), `src/core/conversation/group-engine.ts` 802 → 416 (+ `group-settings.ts`, `group-round.ts`), `src/renderer/panels/ModelsPanel.tsx` 756 → 124 (+ `panels/models/` 5 files), `src/renderer/panels/GroupPanel.tsx` 738 → 370 (+ `panels/group/` 4 files); quality gate 0 recorded debt |
| Hidden renderer CDP | **PASS** on the dev build (11 rail items, navigation 会话→设置, health and authenticated invoke OK, 0 console errors, 2591 ms) and on the packaged `release/win-unpacked/Looma Desk.exe` (same checks, 3355 ms) |
| Keyless live checks | `pnpm run verify:live` — **PASS** (model, remote/TLS and phone-protocol smokes) |
| GitHub Actions CI | push to `main` — **PASS** on run `51047086850`: `verify` (Windows: gates, tests, five typechecks, build, bundle gate, hidden-renderer CDP), `package` (Windows: `dist:dir`, bundle and packaged-runtime gates), `cross-platform` (ubuntu-latest and macos-latest) |
| Orca-inspired capabilities | Task ownership and dispatch refuse stale or duplicate reports and block after three failures; provider session resume is used only when declared and falls back to full context on an invalid handle, with a one-line status comment; worktree read-only status/diff views refuse symlink escapes and pass `--no-optional-locks --no-ext-diff --no-textconv`; out-of-process plugins have a closed capability set and distinct refusal codes; scheduled/webhook triggers store only a secret digest and never replay missed slots; 429 rate windows honour `Retry-After` and survive restart. Earlier passes add context compaction, native notifications, worktree isolation, streaming deltas and provider failover. 104 tests across the seven feature suites plus the earlier compaction, engine-aggregation and real-HTTP failover cases |
| MCP tool servers, tasks and memory management | Manifest validation refuses duplicate ids, non-absolute or missing commands, malformed args/env and out-of-range timeouts; every list/call opens one short-lived process with a filtered environment, bounded output and a timeout; Windows `.cmd`/`.bat` shims launch through `cmd.exe` and arguments containing `& \| < > ^ % "` or newlines are refused before spawning; session tracking survives disable-then-re-enable races. Malformed task create/update input raises a displayable `TaskError` (HTTP 400 on the local API) instead of a `TypeError`; task restore rejects bad rows. Memory expiry is pruned on restore (adopted so the next save deletes the rows), on every save and during `recallFor`, while edit, scoped clear, export and injection audit paging stay available. All 48 tests in `tests/mcp.test.ts` (17), `tests/tasks.test.ts` (17) and `tests/memory-upgrade.test.ts` (14) pass |
| Live agent activity | The engine brackets each awaited adapter call; the host refcounts per agent and exposes a read-only view; the UI shows a working badge without overwriting the configured state. Four regression tests cover success, adapter failure, a throwing observer and the cleared view |
| Persistence safety | Fault-injected SQLite transactions, unchanged-row snapshots, adopted deletion baselines and restart recovery tests pass |
| Remote boundary | Canonical Ed25519 keys, session/device binding, signed-request shape and timestamp checks, nonce replay rejection, capability denial, revocation, proof throttling and audit coverage pass |
| UI and reachability | Store-level asynchronous feedback, draft preservation, centralized navigation, locale wiring, diagnostics redaction, mobile refresh and stable error-code recovery pass |
| Store and runtime safety | npm global installs target an explicit, probed prefix; pnpm and yarn are pinned to the private runtime with per-command env and PATH; archive entries must stay under the expected root and may only be regular files, directories or relative symlinks resolving inside it, with a 1 GiB / 200,000-entry ceiling; POSIX tar metadata is parsed and validated in-process; draft provider tests never persist a key |
| Compiled bundles | **PASS** — source gate plus `vite build` (renderer 485 KB across 5 chunks), `build:main` (1524 KB), `verify:bundle` PASS |
| Final artifacts and provenance | **PASS for tags `v0.5.4` and `v0.5.5`** — the 0.5.4 artifacts were rebuilt on 2026-12-21 from `5962bc0` with `build-info.json` recording that commit and tree with `dirty: false`; `verify:release` passed against that tree (zip build-info and `app.asar` byte-identical to the unpacked tree); `verify:checksums` matched all three hashes; smoke probes passed on the unpacked tree, the extracted ZIP, the portable exe (from an ASCII path) and the silently installed NSIS build; packaged CDP probe passed. Release run `51043790084` built and published `v0.5.5` from tagged commit `4366379`; its five assets are downloadable and the attached `SHA256SUMS.txt` lists the three distributables |

Historical live-model, TLS, packaged-window and installer observations remain in
`VERIFICATION.md`, but they belong to the builds named there. They are not final-tree
acceptance evidence.

---

## 5. What is not done

1. **Artifacts are unsigned — including every published 0.7.x/0.8.x release.** Releases
   through v0.8.1 (2026-12-29) were published by `.github/workflows/release.yml`
   to `https://github.com/Alex663028/looma-desk` as NSIS installer, zip, portable
   exe, `SHA256SUMS.txt` and `sbom.cdx.json`, and none of them is code-signed:
   SmartScreen warns, and the in-client updater's SHA-256 check against
   `SHA256SUMS.txt` is the integrity guarantee that exists today. The SignPath
   material (`.signpath/artifact-configuration.xml`, workflow steps gated on
   `SIGNPATH_ORGANIZATION_ID`) is prepared but not active — no application has
   been approved and no signing variable/secret is configured, so the steps
   skip. The NSIS installer is assisted since 0.8.1 (install-directory page,
   per-user, no admin); user data stays in `%APPDATA%` regardless of the
   chosen directory. Because electron-builder output is not reproducible, bytes from
   different builds differ; each build's `build-info.json` and `SHA256SUMS.txt`
   describe that build's own bytes. (Historical detail: the v0.5.5 tag marks
   `4366379`, v0.5.4 marks `5962bc0`.)
2. **No human click-through of this tree.** Smoke mode proves Electron main/CommonJS loading,
   database/host startup, HTTP startup and renderer serving, and was re-run on the unpacked
   tree, the extracted ZIP, the portable executable and the silently installed NSIS app
   (all `SMOKE PASS`, exit 0). The hidden-renderer CDP check was run on both the dev build
   and the packaged `release/win-unpacked/Looma Desk.exe`: 11 rail items mount, navigation
   会话→设置 changes the active page and title, `/api/health` answers OK, an authenticated
   `/api/invoke` round-trips and the renderer console is clean. An earlier `93a50ee` CDP
   pass covered all panes and 21 visible buttons; the `5e826dd` build was also launched
   normally and answered `/` and `/api/health` with 200. A person has still not clicked
   through the panes and no agent process was started.
3. **No optional agent runtime is shipped or supervised.** `src/shell/lifecycle.ts` is a
   pure state machine, not a process supervisor. `BUNDLED_RUNTIME` deliberately rejects its
   placeholder version/checksum. A real runtime artifact, build-time checksum and actual
   start/readiness/stop probes are still required. The agent store manages external CLIs;
   it does not make them inference backends.
4. **No code-signing certificate and no active signing route.** Installers are
   unsigned, so SmartScreen warns. [docs/SIGNING.md](docs/SIGNING.md) has the
   runbook and the route comparison (SignPath Foundation free for OSS is the
   recommended path for this repository; its repo-side material is prepared,
   the application/approval is not done). The release workflow already
   consumes `WIN_CSC_LINK` / `WIN_CSC_KEY_PASSWORD` secrets and the SignPath
   variables, and verifies the signature when either route is configured;
   until then it records `unsigned` and the release notes say so.
5. **The phone UI has not been used on a physical phone.** Protocol, same-origin serving,
   browser cryptography and grant flows are tested; the touch interface is not.
6. **API-key persistence is platform-dependent.** The desktop shell seals keys with the OS
   keystore; headless `serve.ts` uses an AES-256-GCM key file beside the database. The
   headless key file protects a copied `credentials.json`, not a process already running
   as the same user. An unavailable keystore keeps keys in memory for that session.
7. **No skill marketplace or directory watcher; updates are in-client but never
   silent.** Since 0.7.1 a packaged build checks GitHub Releases once after launch
   (the check can be turned off; discovery follows the `releases/latest`
   redirect since 0.7.11, API as fallback), and on request downloads the installer, verifies
   its SHA-256 against the release `SHA256SUMS.txt`, and starts it only after the
   person confirms. It never downloads or installs an update by itself, and
   because the build is unsigned the Windows installer prompts are part of the
   flow, not an error.
8. **Trademark clearance and legal review are not done.** `docs/COMMERCIAL.md` is the
   decision document; a repository check cannot settle those questions.

---

## 6. Compliance position

This is an independent implementation. The capability specification was frozen in
`docs/spec/FUNCTIONAL-SPEC.md`; research material lives outside the repository.

- `scripts/compliance-check.mjs` fails on forbidden identifiers, unattested or disallowed
  dependencies, missing records, or a built-in catalogue entry the product may not point
  people at. The current gate passes over 427 files, 15 declared dependencies and eight
  npm catalogue entries (plus manual entries such as Hermes Agent, which name
  no package).
- `scripts/similarity-check.mjs --against <upstream-tree>` provides byte-identity and
  shared-shingle evidence for an after-the-fact review; it is not run while writing code.
- Every declared dependency is listed in `THIRD_PARTY_NOTICES.md` and attested in
  `docs/compliance/FORBIDDEN-PATTERNS.json`. The gate covers declared dependencies, not a
  full installed-tree licence audit.
- `docs/compliance/CLEAN-ROOM.md` records the process and `EVIDENCE.md` separates
  reproducible engineering claims from items requiring a person.

**Not legal advice.** Have counsel review the clean-room record and run a trademark search
before commercial release.

---

## 7. Where to start reading

| If you want to understand… | Read |
|---|---|
| What the product is supposed to do | `docs/spec/FUNCTIONAL-SPEC.md` |
| How the pieces fit | `src/host/app-host.ts` |
| How a turn actually runs | `src/core/conversation/group-engine.ts` |
| How money is kept safe | `src/core/ledger/budget-ledger.ts` |
| How persistence commits and rolls back | `src/host/persistence.ts` |
| How the phone is kept out or narrowed | `src/host/secure-gateway.ts` |
| How desktop navigation is constrained | `src/shell/navigation.ts` |
| How diagnostics avoid leaking secrets | `src/renderer/view-model/diagnostics.ts` |
| What a backup may and may not contain | `src/host/backup.ts` |
| How to sign it | `docs/SIGNING.md` |

---

## 8. Next acceptance steps

1. ~~Run `pnpm run verify:source` and rebuild all three artifacts from the final tree.~~
   Done on 2026-12-12 **after** committing the repair as `5e826dd`: source gate exit 0,
   `dist:release` rebuilt NSIS, ZIP and portable from the committed bytes.
2. ~~Run the strict artifact gate, generate `SHA256SUMS.txt`, and verify it with both the
   project tools and `sha256sum -c`.~~ Done on the rebuilt artifacts: bundle gate 22/22,
   checksum gate 13/13, full `pnpm run verify:release` exit 0 on the clean checkout, and
   `sha256sum -c` — 3/3 `OK`.
3. Launch the rebuilt desktop window; check `/api/health`, pane entry, language switching,
   remote enable/pair/grant/revoke, and persisted-state recovery.
4. Exercise the installer, portable executable and a physical phone.
5. Decide whether to ship a real optional runtime before advertising runtime readiness.
6. Complete signing, trademark and legal gates before commercial publication.
7. The 2026-12-21 pass closes the automated parts of steps 1–3 for 0.5.4 (clean rebuild,
   strict artifact/checksum gates, dev and packaged CDP checks, smoke on ZIP/portable/NSIS
   and keyless live smokes). A human click-through and a physical phone remain open.
