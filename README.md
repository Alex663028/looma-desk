# Looma Desk

A local-first desktop control plane for a team of AI agents.

本地优先的 AI agent 团队控制面：分工、预算、权限，都在你手里。

<!-- TODO screenshot: hero image — group chat with 3 agents in one round plus the
     bottom status bar (cost / running agents / pending approvals), dark theme, 1280px -->

- **A team, not a chat window** — build a roster of agents, run group
  conversations with turn policies (round-robin / @mention / moderator / bounded
  relay), and dispatch work from a task board with owners, dependencies and
  escalation to a human; reusable skills and four-scope memory included.
- **Cost and credentials under your control** — each agent binds its own model
  (any OpenAI/Anthropic-compatible endpoint, including local Ollama / LM Studio);
  hard budget caps stop a call *before* it spends. API keys are sealed by the OS
  keystore and never enter the UI, logs or exports.
- **Agents can work out of the box** — built-in tools give every bound agent
  web search, web fetch, and workspace file list/read by default; file write
  and shell commands in the agent workspace wait for your approval. Any of
  them can be denied per agent (`builtin/*`).
- **Tool access is default-deny** — MCP servers install disabled and are granted
  per agent, per tool; destructive calls need human approval; every call lands in
  an audit log (arguments stored as hashes only); an optional OS sandbox can wrap
  each server or plugin. A server can also be a remote resident node over
  Streamable HTTP (another always-on machine on your LAN or Tailscale) under the
  same grants and approval rules; it sees tool arguments, so only connect
  networks you trust. The companion daemon for that machine ships in this
  repository as [looma-node](node/README.md): one command turns an old phone,
  Raspberry Pi or NAS into a token-authenticated node with system, files,
  schedule and Home Assistant tool groups.

Define agents, run group conversations between them, give them reusable skills,
and control what they remember — with hard cost caps, local storage, and a full
audit trail. The application owns orchestration, storage and UI; it delegates only
single-agent inference to interchangeable adapters.

> **Status: M7 + hardening (0.8.11).** A real desktop application with a phone companion.
> `pnpm run dist:release` produces an assisted NSIS installer (with an
> install-directory page) plus zip and portable
> Windows x64 artifacts, each self-contained with the Electron runtime; the renderer,
> main process and TLS remote gateway are all inside the package. Real model integration (any OpenAI/Anthropic-compatible endpoint), durable
> local SQLite, and device-level remote security (Ed25519 identities, mutual
> handshake, signed replay-proof requests). The behaviour suite covers the domain,
> host, gateways and renderer view-models. The 2026-12-17 pass adds MCP tool servers,
> a task board and expanded memory management.

> **Unreleased hardening pass** (source audit of 0.8.11): the checksum-signing
> public key is now pinned in `src/host/update-signature.ts` (the offline
> private key stays outside the repository) so an in-client update verifies
> `SHA256SUMS.txt.sig` against it once a release is signed; the remote gateway no
> longer maps persistent memory reads to a pairing-baseline grant (memory stays
> local-only for both read and write) and drops unreachable `approval.resolve`
> mappings for budget/revocation — checked by a test that every mapped capability
> is actually grantable; `agent.import` rejects a document that reuses an existing
> agent id unless `replace` is set and validates the whole batch before touching
> the roster; the desktop shell now takes the same data-directory instance lock as
> the headless server, and a lock naming a recycled pid is reclaimed using the
> process start time; `shell_exec` stops the whole process tree on abort/timeout
> (process group on POSIX, `taskkill /T` on Windows) instead of only the shell;
> the release workflow now runs `verify-release.mjs --provenance` against the
> pushed commit, verifies an offline `SHA256SUMS.txt.sig` against the pinned key
> before publishing, and removes a stale `.sig` left by an earlier run of a tag;
> CI enforces the coverage thresholds on every push and the denominator keeps
> renderer view-model/state logic (only the React `.tsx` components are excluded);
> the phone surface fixes eight undefined CSS variables, ships its own smaller
> stylesheet, applies the stored theme, and loads group histories in parallel;
> `agentBindings`/history refresh failures keep the rest of the snapshot; the
> same error returning after a successful refresh toasts again. Covered by new
> behaviour tests for every item.
>
> **0.8.11** closes the follow-up audit (WorkBuddy + DSH re-review of 0.8.10):
> manual MCP console calls now pass the same destructive-call approval gate
> (and need `confirm` over the local API), session approval binds to the exact
> arguments approved (fingerprint, max 10 repeats), draft provider test/discover
> can no longer pair a saved key with a caller-chosen URL, `shell_exec` is
> disclosed as full user privileges (not sandboxed) in its description and the
> approval prompt, `web_fetch` streams under its 2 MB cap and pins connections
> to DNS answers it checked, credential writes commit memory only after disk,
> every queued approval is individually decidable, and workspace file
> read/write verify the opened handle (hard links refused).
>
> **0.8.10** is a security-fix release from an independent audit: builtin
> `file_write` can no longer follow a dangling symlink out of the workspace,
> `web_fetch` refuses private/reserved addresses in literal and DNS-resolved
> form, a credential file that cannot be read or opened is never overwritten
> by the next write, chat requests follow only same-origin 307/308 redirects
> (keys and conversation never ride to another host), and builtin
> shell/file-write approvals are one-at-a-time with full-argument expansion
> and a visible countdown. **0.8.9** made store-installed agents join the
> roster and grew the Agent Store to 22 entries; **0.8.6–0.8.8** added the
> builtin web/file/shell tools, multi-engine search fallback, and a fixed
> sidebar that long conversations cannot scroll away.
>
> **0.8.2** fixes the tab bar scrolling the whole page on re-render (clicking
> "check for updates" in Settings jumped back to the top) and seeds a default
> **Hermes** agent on first launch: it appears in the roster ready to bind a
> model, and answers as the offline mock until you do. Nous Research's
> Hermes Agent (MIT) is also listed in the Agent Store as a manual entry with
> its official install command — looma does not bundle it (its installer is
> hundreds of MB and it needs your own model key via `hermes setup`), and
> deleting the seeded agent never brings it back.
>
> **0.8.1** verifies the Electron fuses in the shipped executable, gives the
> NSIS installer an install-directory page (still per-user, no admin; data
> stays in `%APPDATA%`), and adds launch tracing to `startup.log`. Honest
> status: on the maintainer's Windows machine, double-clicking the installed
> app still does not reliably open a window; the shipped
> `Start Looma Desk (compatibility).cmd` launcher works, and the startup log
> now shows where a double-click dies. See
> [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).
>
> **0.8.0** is the single-sidebar shell: navigation and the conversation list
> live in one sidebar, like ZCode / DSH / WorkBuddy, instead of a rail plus a
> separate list column.
>
> **0.7.11** discovers updates via the github.com `releases/latest` redirect,
> with the GitHub API only as fallback; **0.7.10** flips the Electron
> `RunAsNode` fuse off so an inherited `ELECTRON_RUN_AS_NODE=1` cannot turn a
> double-click into a silent exit; **0.7.7–0.7.9** turn the Windows renderer
> sandbox off by default, widen the conversation pane, fix the
> simulated-human test findings, and make a manual update check always
> report back.
>
> **0.7.6** is a security-fix release from the 2026-12-28 audit: sandboxed
> MCP servers/plugins without an explicit workdir now get a private
> per-instance directory instead of the whole temp folder, the updater keeps
> the installer in the app data directory and re-verifies its SHA-256
> immediately before install, the MCP HTTP client follows redirects manually
> (stripping credentials cross-origin), streams bodies under a hard ceiling
> and caps concurrency, write-named tools need approval even when a server
> claims they are read-only, looma-node rejects symlink components in file
> paths, sensitive local-API channels require explicit confirmation, and
> signed SHA256SUMS files are verified against a pinned key when published.
>
> **0.7.5** replaces the native File/Edit/View/Window menu bar with an app menu
> behind a menu button at the top of the left sidebar: new conversation, new
> agent, settings, refresh, reload, zoom, full screen, DevTools, minimize, close,
> about and quit, in Chinese or English. The shortcuts that bar carried still work
> (`Ctrl+R` refresh, zoom, `F11`, `Ctrl+Shift+R`, `Ctrl+M`, `Ctrl+W`), `F12` now
> opens DevTools, and `Ctrl+C/V/X/A/Z` never needed the menu.
>
> **0.7.4** aligns the conversation window with mainstream agent clients
> (DSH / ZCode / WorkBuddy): right-aligned user bubbles, full-width agent
> replies, collapsed tool-call cards, a welcome empty state with suggestion
> cards, a large rounded composer with a circular send button, and a
> searchable conversation list grouped by recency.
>
> **0.7.3** fixes in-client update checks failing with "fetch failed" on
> networks where GitHub needs a proxy: update traffic now goes through
> Chromium's network stack (system proxy and OS certificates) with Node
> fetch as fallback, a failed check retries once, and network errors are
> classified (DNS/refused/timeout/TLS/reset) with a manual-download link.
>
> **0.7.2** makes the conversation pane a full-pane chat (message list
> fills the pane and scrolls independently, composer pinned to the bottom)
> and allows single-agent conversations, so creating a new conversation no
> longer requires picking at least two agents.
>
> **0.7.1** fixes the add-node wizard's connection test, which failed with
> "channel is not available on the local API" in 0.7.0: the probe channel is
> now exposed on the token-gated local API the renderer itself uses (it stays
> off the remote gateway).

## What's new in 0.7.0 — remote resident nodes

Your agent team can now use tools on a machine that stays on while your PC is
off:

- **MCP over Streamable HTTP** — an MCP server no longer has to be a local
  subprocess. Looma connects to a remote server (JSON and SSE responses,
  session handling, timeout and cancellation) under exactly the same rules as
  a local one: installs disabled, per-agent default-deny grants, human
  approval for destructive calls, hashed-argument audit log. Header values
  (e.g. a Bearer token) are sealed like env values and never reach the UI.
- **looma-node daemon** — the companion server for that always-on machine
  ships in this repository ([node/README.md](node/README.md)). One install
  script turns an old phone, Raspberry Pi, NAS or spare PC into a node with
  token authentication, tool-group switches (system / files / schedule /
  Home Assistant, only system on by default), a files root that refuses path
  traversal and symlink escapes, a schedule that runs allowlisted commands
  only, and a JSONL audit log. Zero dependencies; the node needs Node.js 18+.
- **Add-node wizard** — the MCP pane has an "Add looma-node" card: type the
  host and token, test the connection (unauthorized / unreachable / timeout
  are told apart), and the node appears in the list with an online/offline
  badge.

Honest limits: looma-node speaks plain HTTP without TLS, so run it on your
LAN or a VPN such as Tailscale and never expose it to the public internet;
the node sees tool arguments, so only connect machines and networks you
trust. The Windows installer is still unsigned (SmartScreen guidance below).

## Try it in 30 seconds

1. Download `Looma.Desk-0.8.11-x64.exe` from
   [Releases](https://github.com/Alex663028/looma-desk/releases) (Windows x64,
   per-user install, no admin needed; zip and portable builds are there too).
2. The build is unsigned, so SmartScreen will warn. Verify first, then run:
   `Get-FileHash ".\Looma.Desk-0.8.11-x64.exe" -Algorithm SHA256` and compare
   with `SHA256SUMS.txt` from the same Release; if it matches, choose
   **More info → Run anyway**.
3. First launch seeds a **Hermes** agent so the roster is not empty. Open
   **Models**, add a provider (presets include OpenAI, Anthropic, DeepSeek,
   Moonshot, OpenRouter, Ollama, LM Studio), save a key, add a model, press
   **Test**.
4. Bind Hermes (or any agent) to the model and send the first message.
   Unbound agents use an offline mock, so you can explore the UI without
   spending anything.

## Install (end users)

No Node.js, pnpm or other runtime is needed: the Windows x64 installer bundles the
Electron runtime (Chromium + Node 24), the host, the renderer and the built-in SQLite
engine.

1. Download `Looma Desk-0.8.11-x64.exe` (the NSIS installer) from the GitHub Release
   for the version you want, or use `Looma Desk-0.8.11-x64.zip` / the
   `-portable.exe` when you prefer no installation.
2. Double-click the installer. Since 0.8.1 it is an assisted wizard with an
   install-directory page, so you can choose which drive it lives on; it still
   installs for the current user without admin elevation, creates Desktop and
   Start-menu shortcuts and launches Looma Desk. Your data stays in
   `%APPDATA%\Looma Desk\` whichever directory you pick.
3. The build is unsigned, so Windows SmartScreen may show "Windows protected your PC";
   check the SHA-256 against `SHA256SUMS.txt` from the same Release, then choose
   **More info → Run anyway**. GitHub replaces spaces in release attachment names
   with dots, so the downloaded installer is named `Looma.Desk-0.8.11-x64.exe` while
   `SHA256SUMS.txt` lists the same bytes as `Looma Desk-0.8.11-x64.exe`; hash the file
   you actually downloaded:
   `Get-FileHash ".\Looma.Desk-0.8.11-x64.exe" -Algorithm SHA256`.
4. On first launch a default **Hermes** agent is seeded (unbound — offline
   mock until you bind a model). Open **Models** to add an API provider/key;
   the app itself starts offline and stores its data in
   `%APPDATA%\Looma Desk\`.
5. If double-clicking the installed app does nothing on your machine, use the
   shipped `Start Looma Desk (compatibility).cmd` beside the executable, and
   check `startup.log` in the data folder — since 0.8.1 it records each
   launch step. This is a known, not-yet-fixed issue on the maintainer's
   machine; see [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

Optional features fetch their own external pieces on demand: the Agent Store installs
external agent CLIs (Hermes Agent is the exception — a manual entry pointing at
Nous Research's official installer, because that installer is hundreds of MB
and needs your own model key), MCP servers are external processes you register,
and model calls go to the provider you configure.

**Updates:** after launch the client follows the github.com `releases/latest`
redirect once to learn whether a newer version exists (the GitHub Releases
API is only a fallback when the redirect cannot answer) (turn this off in **Settings → About / Update**, or set
`LOOMA_DISABLE_UPDATE_CHECK=1`); a newer release lights up the status bar, and from
Settings you can download it in-client — the installer is verified against the
release's `SHA256SUMS.txt` before the **Install and restart** button appears. The
in-client update only ever connects to this repository's GitHub Releases, the
installer is unsigned so Windows SmartScreen may still ask you to confirm, and
nothing is ever downloaded or installed silently. A failed or offline automatic
check is ignored.

## Run it (from source)

Prerequisites: **Node.js 24 or newer** (for `node:sqlite`), **pnpm 11.22.0** (the
version in `packageManager`, `corepack enable` works) and on Windows an **ASCII-only**
output path for the NSIS/portable packaging targets.

Browser (no install, same renderer):

```sh
pnpm install
pnpm run build:ui
pnpm start                 # http://127.0.0.1:4310
pnpm start:remote          # also starts the TLS remote gateway + pairing QR
```

The interface defaults to Chinese. The renderer sends its language on every request
(`Accept-Language`), so catalog, installer, preflight and runtime messages follow the
interface toggle; a headless run can set `LOOMA_LOCALE=en` instead.

Desktop / installer (all three targets bundle the Electron runtime):

```sh
pnpm run dist:dir          # unpacked app in release/win-unpacked (build output, git-ignored)
pnpm run dist              # assisted NSIS installer + portable .exe + .zip
pnpm run dist:nsis         # assisted NSIS installer (needs an interactive desktop)
pnpm run dist:release      # all three: NSIS installer, zip, portable .exe
```

```sh
pnpm run verify            # compliance + runtime + quality gate + golden journey + tests + 5 typechecks + icon
```

## How it compares

| | Single-agent chat clients | Orca-style agent IDEs | Looma Desk |
|---|---|---|---|
| Core shape | One model conversation window | A workbench centred on repos/worktrees | A control plane centred on an agent team |
| Multiple agents | Usually none, or simulated by prompts | Parallel sessions | Native roster + group turn policies + task dispatch |
| Model binding | One global model | Per session / tool | Per agent, mixing cloud and local models |
| Cost control | Read the bill afterwards | Depends on the tool | Hard caps enforced before the call |
| Tool permissions | Installed plugins can just run | Depends on the tool | MCP default-deny, per-agent grants, human approval for destructive calls, full audit |
| Where data lives | Often in the cloud | Local repository | Local SQLite; no project server, no account |
| Platforms | Commonly multi-platform | Multi-platform | **Packaged for Windows x64 only** (the browser UI runs from source elsewhere) |
| Maturity | Many mature products | Mature | pre-1.0, single maintainer, unsigned installer |

## What works today

| Capability | State |
|---|---|
| **Model integration** — any OpenAI/Anthropic-compatible endpoint, per-agent binding, per-provider credential isolation, route-aware token/cost caps | implemented + tested + UI |
| F1 multiple agents — create/edit/duplicate/archive/delete, states, roster export/import | implemented + tested + UI |
| F2 group chat — turn policies, idempotent send, hard budget stop | implemented + tested + UI |
| F3 skills — parse, install, enable/revoke, version, global/agent/group bindings, persisted injection | implemented + tested + UI |
| Adapter plugins — separate process per turn, manifest contract, per-agent routing | implemented + tested + UI (management and routing; a plugin is isolated by process, not sandboxed) |
| Agent store — install/update/remove external agent CLIs, private Node runtime; Hermes Agent listed as a manual MIT entry (official installer + `hermes setup` key, not bundled) | implemented + tested + UI (management only; not an inference backend) |
| F4 memory — 4 scopes, retrieval, injection audit, edit/forget/scoped clear/export, expiry pruning on restore/save/recall | implemented + tested + UI |
| Tasks — per-group tasks with owners, dependencies, dispatch attempts, escalation and a task panel | implemented + tested + UI |
| MCP tool servers — manifest install (starts disabled)/enable/remove, per-agent tool grants (default-deny), human approval for destructive calls, optional OS sandbox per server/plugin (bubblewrap/Seatbelt; refused where none exists), per-turn tool schema discovery, model tool calls and bounded result loops, filtered env, Windows `.cmd`/`.bat` launch with metacharacter refusal | implemented + tested + UI |
| F5 remote access — pairing, device trust, permission gate, audit, time-limited send grant | implemented + tested + UI |
| F5 TLS gateway — Ed25519 identities, mutual handshake, signed requests, replay protection | implemented + tested |
| Phone protocol client | implemented + tested |
| Local persistence — SQLite, frozen migrations, durable per turn | implemented + tested |
| Renderer UI — eleven panes (including Tasks and MCP tools), draft-safe composer, cost panel | implemented + tested |
| Electron desktop app — window, single instance, remote gateway | window title, DOM load, `window shown` and `/api/health` → 200 observed on the packaged build of the 2026-12-13 tree; sealed `LOOMA_SMOKE=1` probe and `verify:release` provenance checks pass; CI adds a hidden-renderer CDP check (`verify:cdp`) |
| Storage runtime | requires `node:sqlite` (Node 24, the engine the package declares); confirmed in both host Node and the pinned Electron — see `EVIDENCE.md` |
| QR pairing payload + SVG | implemented + tested |
| Phone UI — inbox, agents, usage, settings over TLS | implemented + tested (not yet used on a physical phone) |
| Application icon | generated from code, pixel-verified |

> **“Export data” is an export, not a restorable backup.** It is a versioned JSON
> document with the core team, conversations, skills and memory rows; this build has
> no import path, and it does not contain tasks, triggers, plugins, MCP servers,
> worktrees or provider rate windows. Use it for inspection/migration input, not as
> your only copy of the workspace.

## Layout

| Path | Purpose |
|---|---|
| `docs/spec/FUNCTIONAL-SPEC.md` | **Frozen** capability specification — the clean-room boundary |
| `docs/spec/PLUGIN-PROTOCOL.md` | Adapter plugin contract: manifest, wire protocol, limits, lifecycle |
| `docs/spec/TRIGGERS.md` | Triggers: schedule, inbound webhook, scheduler rules |
| `docs/spec/RATE-WINDOWS.md` | Rate windows: reading `Retry-After`, waiting, remembering across restarts |
| `docs/compliance/` | Clean-room record + gate rules |
| `docs/REVIEW.md` | Index to the review log: three volumes under `docs/review/` |
| `scripts/compliance-check.mjs` | Forbidden-identifier and dependency-license gate |
| `scripts/quality-gate.mjs` | Changed-file quality gate and debt ratchet (`docs/quality/ratchet-baseline.json`) |
| `scripts/golden-journey.mjs` | Canonical first-run → configuration → group round → data-export journey |
| `src/contracts/` | Domain types, events, narrow IPC contract |
| `src/core/` | Pure-TS domain: roster, conversation, capabilities, recall, ledger, storage, remote, **models**, **mcp**, **tasks**, adapters |
| `src/host/` | Application host, typed dispatch, SQLite persistence, web server, loopback gateway |
| `src/renderer/` | React UI: panels, view-models, store, bridge |
| `src/shell/` | Electron main process, lifecycle, window and runtime bundle |
| `tests/` | Behaviour tests (built-in `node:test`) |

## Architecture in one paragraph

The renderer talks to the host through exactly one function: `invoke(channel,
payload)`. Both the desktop window and a browser tab load the same renderer and
reach the host through a loopback HTTP POST to `/api/invoke`, protected by a
per-launch token. Both reach the same `AppHost.dispatch`, so the business logic
exists once. Every mutating channel persists to SQLite before it returns, which is
why a force-kill loses nothing. Remote devices enter through a separate TLS gateway
that binds the LAN only while remote access is explicitly enabled; every request
passes the same permission gate, so "remote" is a narrower channel, never a wider
one. Budget changes require the separate `approval.resolve` capability, not merely
permission to send messages.

## Connecting a real model

In the **Models** pane:

1. Pick a preset (OpenAI, Anthropic, DeepSeek, Moonshot, OpenRouter, Ollama, LM Studio)
   or type your own base URL.
2. Paste the API key and press **Save key**. The key is sealed by the OS keystore
   (DPAPI on Windows, Keychain on macOS) and written to `credentials.json` in the app's
   data folder; the headless server uses an AES-256-GCM key file instead. It is never
   written to the database, never sent to the UI, and never logged. A platform without
   a usable keystore keeps the key in memory for that session and the card says so.
3. Press **Add provider**, then add a model id (e.g. `gpt-4o-mini`, `claude-sonnet-4-5`,
   `deepseek-chat`, `llama3.1`), then **Test** to probe it.
4. Bind an agent to that model. Unbound agents keep using the offline mock.

Cost is computed from the provider's reported token counts against a price table
(`src/core/models/pricing.ts`). An unknown model reports **price unknown** rather
than inventing a number, and a local provider costs zero. The per-turn usage is
attached to the message and rolled into the Usage pane.

To check the whole path without a real key, run the self-contained live smoke; it
starts its own host and a fake OpenAI-compatible endpoint:

```sh
node scripts/smoke-model-live.mjs
```

To exercise the same path against a real provider, supply the values through the
environment. The key is held in memory, never written to the tree, and scrubbed
from the output:

```sh
LOOMA_LIVE_API_KEY=... LOOMA_LIVE_BASE_URL=https://... LOOMA_LIVE_MODEL=... \
  pnpm run verify:live:real
```

## Remote access security model

Remote access is **off by default**. When you enable it, the host serves TLS with a
self-signed certificate generated on first run (cached, and regenerated automatically
when a new host name or LAN address appears). The remote path then requires:

| Layer | Mechanism |
|---|---|
| Transport | TLS with a locally generated certificate. The certificate is **not** pinned by the browser; the application-level Ed25519 identity below is pinned, and the person compares the short fingerprint on both screens |
| Device identity | Ed25519 keypair per device, pinned as a short fingerprint (`A8B1-3C4D-…`); public keys must be canonical base64url SPKI, and duplicate live or revoked keys are refused |
| Handshake | mutual challenge-response — both sides prove possession before a session exists; sessions bind the signing device id **and** public key |
| Every request | individually signed over the channel + payload digest, with bounded string fields, a safe-integer timestamp within the allowed skew, and a nonce burned only after all checks succeed |
| Authorisation | the same permission gate as local calls, with a default-deny remote channel map. Persistent-memory mutation is not remotely exposed; audit reads require `roster.read` |
| Granting | read-only by default; the computer can grant `group.send` for a bounded time (15 minutes by default, one hour maximum), and the grant auto-expires |
| Revocation | one click; live sessions die on their very next request |
| Audit | allowed and denied actions, failed pairings/proofs, throttling, unexposed-channel probes and successful challenge issuance. A dispatch failure changes an earlier “allowed” row to denied; an oversized body produces one audit event |

The unauthenticated pairing and handshake endpoints are rate limited per peer.
Every valid hello consumes handshake budget, including successful ones, and
`/handshake/proof` shares that limiter. Expired peer counters and lockouts are pruned at
most once a minute. The pending-handshake table and sessions are capped, so a peer
cannot grow server state without limit.

A capability refusal carries the stable `capability-not-granted` code; the phone uses
that code, not translated error text, to refresh its capability snapshot once. Any `401`
invalidates its session. A partial refresh failure keeps stale rows but is shown as an
error instead of being hidden.

Static routing rewrites only navigation-shaped paths: `/`, `/m`, paths below `/m/`, and
other extension-less paths served as the desktop SPA shell. API-looking paths and
missing assets are not silently replaced by the app shell. Desktop navigation checks
URL origin and path, denies popup windows, and opens external links only for `https:`,
`http:` and `mailto:` (the last because rendered Markdown supports email links).

Verify the whole thing end to end without a phone:

```sh
node scripts/smoke-remote-live.mjs
```

## Pairing a phone

1. On the computer, open **Remote** and press **Enable remote access**. (The desktop
   application starts the gateway itself; `pnpm start:remote` is the headless
   equivalent.)
2. Press **Show pairing code**. A QR and a short code appear. The QR opens
   `/m#offer=…`; its fragment carries the server key, fingerprint and short code, and
   the phone verifies that pin before pairing. Prefer scanning it over typing the URL.
3. On the phone, scan the QR (or open `https://<computer-ip>:4311/m` and enter the code;
   the manual path has no out-of-band pin and should be used only on a trusted network).
4. Compare the computer fingerprint shown on the phone with the one in the
   computer's **Remote** pane. Pairing stays disabled until the phone can read that
   identity, and every later re-handshake must present the same public key.
5. The phone starts **read-only**. In the computer's **Remote** pane press
   **Allow sending** on that device to grant message sending for 15 minutes; the
   grant expires on its own, and the audit log records it.

The phone and the computer run a mutual challenge-response before any data moves, and
every request afterwards is signed and replay-protected.

## Using it

The window is a single sidebar plus a work area (0.8.0). The sidebar switches
panes and hosts the contextual list — on the conversations pane that is the
conversation list itself, not a second column; the work area shows the
selected pane, with open panes as tabs that scroll sideways inside their own
tab bar. The menu button at the top of the sidebar opens the app menu
(new, settings, refresh, reload, zoom, full screen, DevTools, minimize, close, quit);
the app has no native menu bar.

> **The store installs tools; it does not run them.** A conversation turn is served
> by the API model bound in **Models**. The agent store installs and updates external
> CLIs (Claude Code, OpenCode and similar) and their private Node runtime, but an
> installed CLI is not used as an inference backend yet. The store says so on its own
> page; this note exists because the distinction is easy to miss.

| Shortcut | Action |
|---|---|
| `Ctrl/⌘ K` | Command palette — search every action |
| `Ctrl/⌘ 1…9, 0` | Jump to a pane (`8` store, `9` tasks, `0` MCP tools) |
| `Ctrl/⌘ ,` | Open settings |
| `Ctrl/⌘ B` | Collapse the sidebar |
| `Ctrl/⌘ R` | Refresh everything |
| `Ctrl/⌘ =` / `Ctrl/⌘ -` | Zoom in / out |
| `Ctrl/⌘ 0` in a text field | Actual size (reset zoom) |
| `F11` | Toggle full screen |
| `F12` / `Ctrl+Shift+I` | Toggle DevTools |
| `Ctrl+Shift+R` | Reload the window, ignoring the cache |
| `Ctrl+M` / `Ctrl+W` | Minimize / close the window |
| `Enter` / `Shift+Enter` | Send / newline in the composer |

**Conversations** render agent output as Markdown (code blocks, lists, links), group
turns so a round reads as one unit, and offer per-message actions: copy, quote, retry
the latest reply, or stop a running round. The composer shows which model will answer
and how much budget is left before you send.

**Settings** is a setup check rather than a wall of toggles: it tells you whether a
model is configured, whether agents are bound, whether remote access is on, and states
the security position in plain words.

## Design rules

1. **Orchestration lives in the shell, inference lives in the adapter.** Replacing
   an adapter must not remove any of the four core capabilities. A missing key or a
   provider outage blocks a turn; it never breaks the app.
2. **Local-first and durable.** All state is local; every committed mutation is
   written before the action reports success, and a group round saves after each turn
   so a crash cannot lose work that was already paid for.
3. **Cost safety.** Every inference path checks a budget before it starts. Cost comes
   from the provider's reported usage when there is one and from a labelled estimate
   when there is not — never from zero, which is what an unbilled request looks like.
4. **Secrets stay in the host.** API keys and device private keys never cross into
   the renderer, a URL, a log line or an export.
5. **Narrow boundary.** The UI receives typed requests/responses only — never
   credentials, filesystem handles or raw remote endpoints.
6. **Default-deny remote.** Nothing listens until a person enables it on this
   computer, and every remote action is audited.
7. **Independent naming.** All domain terms, package names, channel names and error
   codes are defined in this project. See `docs/compliance/CLEAN-ROOM.md`.

## Before selling it

`docs/COMMERCIAL.md` is the decision document: what the upstream licence actually
permits, the four gates that must be closed before a commercial release, and how to
tell whether this tree is a clean-room implementation or a derivative work. Three of
the four gates are automated and run in `pnpm run verify`; trademark clearance and the
legal review are not, and cannot be.

## Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by
[SignPath Foundation](https://signpath.org).

- Committers and reviewers: [Alex663028](https://github.com/Alex663028) (repository owner)
- Approvers: [Alex663028](https://github.com/Alex663028)
- Privacy policy: [docs/PRIVACY.md](docs/PRIVACY.md)

## Signing

The build is unsigned by default so a fresh clone never ships a shared key. Releases
therefore trigger a SmartScreen warning; verify the download against the published
`SHA256SUMS.txt` before running it. The repository is prepared for SignPath Foundation
signing (`.signpath/artifact-configuration.xml`, optional guarded workflow steps, the
policy above); until SignPath approval and the `SIGNPATH_*` repository settings are in
place, published builds remain unsigned.

[docs/SIGNING.md](docs/SIGNING.md) covers the three routes that actually work today —
SignPath (free for open source), a cloud-signing CA, and Azure Trusted Signing — plus
why the old `CSC_LINK`-to-a-PFX recipe no longer applies to newly issued certificates,
and the verification commands for each platform.

## Building and releasing

```bash
pnpm run verify       # source gate: compliance, runtime, quality gate, golden journey, tests, five typechecks, icon
pnpm run verify:source # also builds UI/main and checks dist/ (no release artifacts needed)
pnpm run lint         # whole-tree style/compliance/ratchet check without typechecks
pnpm run test:coverage # behaviour suite with coverage thresholds (core, host, shell, contracts)
pnpm run dist:dir     # unpacked app in release/win-unpacked
pnpm run dist         # zip + portable
pnpm run dist:nsis    # NSIS installer
pnpm run dist:release # clean build of zip + portable + NSIS
```

Every packaging command first removes runtime leftovers from `release/win-unpacked`
and any stale `latest*.yml` / `*.blockmap`. `electron-builder.yml` sets `publish: null`
and `nsis.differentialPackage: false`: the app has no electron-updater client, so
packaging emits only the three distributables (plus SBOM/checksums) and never an
unused updater manifest. Source verification deliberately does **not** inspect
`release/`: a clean checkout has no artifacts, and checking them before building made
the release workflow fail. The strict artifact gate runs after packaging instead:

```bash
node scripts/checksum-release.mjs --require-all
pnpm run verify:release # requires a clean git checkout, all three artifacts, and checksums
```

Two GitHub Actions workflows do this automatically:

| Workflow | Trigger | What it does |
|---|---|---|
| `.github/workflows/ci.yml` | push to `main`, pull request | runs the source gate on Windows, the platform-independent checks (lint, five typechecks, golden journey) on Linux and macOS, then builds and checks the bundle |
| `.github/workflows/release.yml` | pushing a `v*` tag | validates tag/version, runs the source gate, builds zip/portable/NSIS, verifies asar/zip contents, writes and verifies `SHA256SUMS.txt`, then publishes exact filenames |

To cut a release:

```bash
git tag v0.8.11 && git push origin v0.8.11
```

Both release and packaging jobs run on `windows-latest`, not Linux: the test suite
contains Windows-only cases, and the packaging step inspects a Windows layout.
`electron-builder.yml` declares only the Windows x64 zip/portable/NSIS targets. The
Linux/macOS CI jobs run static checks only; they do not establish runtime support or
produce deliverables.

> **Non-ASCII paths break the installer targets.** `nsis` and `portable` both execute
> the file they generate, and both fail when the output directory contains non-ASCII
> characters — silently producing a truncated stub, or a portable `.exe` that shows
> "NSIS Error — Error writing temporary file". The `zip` target is unaffected, and CI
> is unaffected because the runner's path is ASCII. The worked recipe is in
> [docs/SIGNING.md](docs/SIGNING.md).

## Notes on the build

- The renderer bundles with Vite. If `node_modules` was created with pnpm's default
  linker on a Windows path containing non-ASCII characters, junction resolution can
  fail; reinstall with `pnpm install --node-linker=hoisted`.
- If pnpm reports `ERR_PNPM_UNEXPECTED_STORE`, pin the store with
  `--store-dir <path>` so every command uses the same one.
- A bundler-free fallback exists (`tsconfig.build-ui.json`) that compiles the
  renderer with `tsc` alone, for environments where Vite's transform cannot run.
- The Electron binary **is** installed in this tree: `release/win-unpacked` is built
  from `node_modules/electron/dist`, so packaging works offline. A checkout that
  skipped the binary can still typecheck (Electron's types are a normal dependency)
  but cannot launch a window.
- Run the packaged executable from a copy, not from `release/win-unpacked`: it writes
  its Chromium profile and `startup.log` beside the executable, and electron-builder
  would zip those into the distributable. `pnpm run clean:release` removes them, and
  `verify:bundle` now fails when they are present.
- Tests run on Node 24's native TypeScript stripping with Node's default per-file
  isolation. Do not use `--test-isolation=none`: locale tests mutate module state, and
  a shared process lets one test file contaminate another.
- On a machine behind a TLS-inspecting proxy, electron-builder's tool download can fail
  with `unable to verify the first certificate`. Run it through the system trust store:
  `node --use-system-ca node_modules/electron-builder/cli.js --win zip portable nsis`.

## Troubleshooting

If the app does not start, or Windows shows "Windows protected your PC", see
[docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md). It includes the honest
double-click status (compatibility launcher works; `startup.log` tracing
since 0.8.1), a diagnostic script and a browser-only path that needs no
Chromium sandbox.

## Security

[docs/SECURITY.md](docs/SECURITY.md) documents the threat model: the local API
requires a per-launch bearer token, pairing is rate limited, remote requests are
signed, and long conversations are trimmed to a token budget with the trimming
reported rather than hidden.

## Review log

[docs/REVIEW.md](docs/REVIEW.md) records what a sceptical read of this codebase
found and what was done about it, including a measured performance defect: saving
after every mutation was quadratic (400 messages cost 6.7 s per save). The
2026-12-12 wiring/hardening pass (§ items 45–59) fixed dead capabilities and
artifact hygiene. The later sequential repair pass (§ items 61 onward) closed the
remaining release-order, persistence rollback, remote identity/audit, asynchronous UI,
navigation, localization and reachability findings. Read both before changing the
persistence layer or the remote surface.

## Repository state

- Branch `main`; history carries the published baseline `033d4d7`
  (`chore: baseline snapshot of the published v0.5.0 tree`) plus the 2026-12-12
  hardening commits. The tag `pre-fix-snapshot` names the tree as received.
- The sequential repair pass is committed as `5e826dd` (`fix: close the reviewed defects
  and gate the release artifacts`); the local-API surface fix as `9e46c98`, the two UI
  probe fixes as `93a50ee`, and the store/models/runtime follow-up as `21a505c`. The
  final audit adds archive hardening, private-runtime pinning for pnpm/yarn and
  machine-checked build provenance, and the follow-up adds a live agent-activity view.
  The Orca-inspired passes add context compaction, native notifications, worktree
  isolation and read-only change views, streaming output, provider failover, task
  ownership and dispatch, provider session resume with a status line, an
  out-of-process plugin protocol, scheduled and webhook triggers, and visible 429
  rate windows; the 2026-12-14 re-review hardened them. The 2026-12-15 follow-up
  adds a changed-file quality gate with a debt ratchet, a hidden-renderer CDP
  check and a golden end-to-end journey. The 2026-12-17 pass adds MCP tool servers,
  the task board panel and expanded memory management; the 2026-12-20 defect pass
  validates host payload fields, forwards the full group turn policy on create and
  rejects non-boolean trigger flags. The same day's repair pass fixes per-provider
  credential isolation, route-aware cost caps, skill injection/persistence, model
  tool-call loops, task/trigger state machines, phone-key persistence, credential
  and audit hardening, and the hidden-renderer gate. 343 files are scanned by the
  compliance gate (348 by the quality gate). The quality gate now ignores comment
  prose when looking for explicit `any`, a test keeps every contract channel in
  the local API channel table (the full contract; sensitive channels additionally require explicit confirmation), and unchanged
  live-stream polls no longer notify subscribers.
- The source gate runs the full behaviour suite and includes the quality gate, golden
  journey and new suites (the suite has grown past 1000 cases; run `pnpm test` for the
  exact count on your tree). The Orca-inspired capabilities above are
  implemented. Rebuild `release/` with `pnpm run dist:release` and regenerate the
  manifest after source changes. The release build records its commit and tree in
  `dist/build-info.json`, embedded in the asar and in `resources/`; `node scripts/verify-release.mjs`
  compares that record with HEAD and proves the zip's build-info and
  `app.asar` are byte-identical to the unpacked tree. `docs/REVIEW.md` and the
  `VERIFICATION.md` sections record what changed. Release artifacts from before this
  repair pass are source-stale until that command is run; the repair pass itself does
  not claim a newly published binary.
- Tag `v0.5.0` and any `release/` files produced before `5e826dd` predate the sequential
  repair and must not be described as rebuilt from the current source. The artifacts on the
  release machine are the ones built after the commit; rebuilt bytes are not reproducible,
  so always check a download against the `SHA256SUMS.txt` that shipped beside it.
- `node_modules/`, `dist/`, `release/` and `data/` are build or local state and stay
  untracked by design.

## Support

开发日志与赞助：https://ifdian.net/a/looma

## License

Apache-2.0. See `LICENSE`, `NOTICE` and `THIRD_PARTY_NOTICES.md`.

This is an independent implementation, not affiliated with any other agent-runtime
or desktop-application project.
