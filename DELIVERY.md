# Handover

What this is, how to run it, what has been verified, and what is honestly not done.

- **Product:** Looma Desk — a local-first desktop control plane for a team of AI agents.
- **Repository:** repair pass on branch `main`; the last source commit is `21a505c` (store,
  models, runtime and docs follow-up), after `93a50ee` (UI probe fixes), `9e46c98` (local
  API) and `5e826dd` (sequential repair), followed by evidence-only documentation commits;
  232 tracked files. The working tree is clean, so the artifact rebuild below belongs to a
  commit rather than to a scratch tree. Tag `pre-fix-snapshot` is the tree as received.
- **Code:** 130 source files / 21,722 non-blank lines · 46 test files / 11,526 non-blank lines.
- **Tests:** 680 run, 680 passing, 0 failed, 0 skipped, 0 cancelled, 0 todo (2026-12-13) ·
  five TypeScript projects typecheck clean (`base`, `renderer`, `desktop`, `electron`/host,
  and `node` for the two ESM entry points).
- **Runtime:** state needs `node:sqlite` — Node 24 for source runs, Electron 45.4.1
  (Node 24.22.3) for the desktop app; `node scripts/verify-runtime.mjs` proves both.
- **Compliance:** `docs/compliance/EVIDENCE.md` maps every claim to the command that
  reproduces it; the legal items that remain are listed there too.
- **Artifacts:** `release/` holds a build of the committed code — `dist:release` was re-run on
  2026-12-13 from `21a505c` and `SHA256SUMS.txt` was regenerated from those bytes. All three
  Windows distributables exist by exact name, the strict bundle gate, the strict checksum
  gate and the full clean-checkout `pnpm run verify:release` pass. They are still
  **unsigned**, and `verify:live` is still unrun (paid keys, physical phone).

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

The distributables in `release/` — `Looma Desk-0.5.0-portable.exe` (106 MB),
`Looma Desk-0.5.0-x64.zip` (147 MB) and `Looma Desk-0.5.0-x64.exe` (116 MB) — were rebuilt
from commit `21a505c` on 2026-12-13 and pass the strict gate in §4; the freshly built
unpacked tree re-passed the sealed smoke probe. The ZIP and portable executables were
booted and smoke-passed in earlier rounds of this tree's ancestry; the boot probes for
these exact bytes are listed in `VERIFICATION.md`.
`release/win-unpacked/` is intermediate, git-ignored build output, not a deliverable.

Their SHA-256 values (`release/SHA256SUMS.txt`):

```
bf8de41a7f50a085f9bacbe9adc5d2e6964c2acfcb0eaddfeb90396550de69dd  Looma Desk-0.5.0-x64.exe
64df14651cda6f9f7024775075f861ee812ecc2cd1acf6793c0736a8ec8cb4ef  Looma Desk-0.5.0-x64.zip
be20957b3f9af9a4c821492324dc35af9750add160f44ebc6605de71f12478c1  Looma Desk-0.5.0-portable.exe
```

Rebuilding the same commit produces different bytes and therefore different hashes — the
manifest that ships is always the one regenerated from the artifacts actually uploaded.

Your data lives in `%APPDATA%\Looma Desk\data\state.sqlite`.

### Build and verify the repaired artifacts

```sh
pnpm run verify:source     # compliance, runtime, isolated tests, 5 typechecks, icon, compiled bundles
pnpm run dist:release      # clean build: NSIS + portable .exe + .zip
node scripts/checksum-release.mjs --require-all
pnpm run verify:release    # clean git checkout + exact artifacts + strict bundle/checksum gates
pnpm run verify:live       # live model, remote and phone protocol checks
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
| **Memory** | Four scopes (session, long-term, persona, shared), relevance + time-decay retrieval under a token budget, and a log of which records entered which conversation. |
| **Models** | Any OpenAI-compatible or Anthropic-compatible endpoint. Per-agent binding; cost comes from the provider's own token counts. The agent store is separate and is not an inference backend. |
| **Remote** | A phone pairs over TLS with a single-use code, proves pinned Ed25519 identities in a mutual handshake, then signs every request. Capabilities are granted per device; revocation takes effect on the next request. |
| **Durability** | Mutations commit to SQLite before success is reported. Failed transactions do not advance the incremental writer's seen/live state, so changed rows and deletions remain pending for retry. |
| **Control** | A running round can be stopped or retried from the conversation UI. Retry re-asks that reply's own question under a fresh event id, so inference really runs again. |
| **Backup** | Settings → 导出数据 writes a plain-JSON archive of local state to `backups/`. Credentials, provider header values and the keystore file are excluded by construction; a paired phone cannot request it. |
| **Interface** | Chinese and English, shared desktop/mobile view-models, pane-entry loading, visible asynchronous failures, and draft-safe saving. |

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

The current source gate was run on 2026-12-13 with Node v26.12.1 and pnpm 11.22.0.
Commands and dated evidence are in [VERIFICATION.md](VERIFICATION.md).

| Claim | Current evidence |
|---|---|
| Source gate | `pnpm run verify` — **PASS**: compliance over 223 files / 15 declared dependencies / 8 built-in agent catalog entries; runtime; isolated tests; five typechecks; icon |
| Behaviour suite | **680/680 passed**, 0 failed/skipped/cancelled/todo |
| Persistence safety | Fault-injected SQLite transactions, unchanged-row snapshots, adopted deletion baselines and restart recovery tests pass |
| Remote boundary | Canonical Ed25519 keys, session/device binding, signed-request shape and timestamp checks, nonce replay rejection, capability denial, revocation, proof throttling and audit coverage pass |
| UI and reachability | Store-level asynchronous feedback, draft preservation, centralized navigation, locale wiring, diagnostics redaction, mobile refresh and stable error-code recovery pass |
| Store and runtime safety | npm global installs target an explicit, probed prefix; archive entry names are validated before extraction; draft provider tests never persist a key |
| Compiled bundles and final artifacts | **PASS** — `pnpm run verify:source` exit 0 (compliance 223/15/8, 680/680 tests, five typechecks, icon, main bundle 1224 KB, renderer 396.55 kB, bundle gate 22/22); `pnpm run dist:release` rebuilt all three artifacts; strict bundle, checksum and full `verify:release` gates PASS; the sealed packaged smoke probe passes (`SMOKE PASS`, host + web server started, renderer served). Installer/portable boot probes from `5e826dd` remain the last end-to-end evidence for those targets |

Historical live-model, TLS, packaged-window and installer observations remain in
`VERIFICATION.md`, but they belong to the builds named there. They are not final-tree
acceptance evidence.

---

## 5. What is not done

1. **Nothing is published and no release tag exists.** The artifacts are built, checksummed
   and gated on the release machine (from commit `21a505c`), but there is no `v0.5.x` tag for
   this pass and nothing has been uploaded. Because electron-builder output is not
   reproducible, the uploaded bytes must be the ones the shipped `SHA256SUMS.txt` describes.
2. **No human click-through of this tree.** Smoke mode proves Electron main/CommonJS loading,
   database/host startup, HTTP startup and renderer serving, and was re-run on the extracted
   ZIP and the installed app. The installed build was then launched normally: it created its
   BrowserWindow, logged `did-finish-load` and `window shown (ready-to-show)`, and answered
   `GET /` → 200, `assets/index-BmCSs_Bn.js` → 200 (386,505 B, byte-identical to the built
   bundle) and `GET /api/health` → 200 `{"ok":true}`. Those observations belong to the
   `5e826dd` build. For the current `93a50ee` tree, an automated CDP click-through covered
   all panes and 21 visible buttons; it found and verified fixes for two real UI defects,
   but a person has still not clicked through the panes and no agent process was started.
3. **No optional agent runtime is shipped or supervised.** `src/shell/lifecycle.ts` is a
   pure state machine, not a process supervisor. `BUNDLED_RUNTIME` deliberately rejects its
   placeholder version/checksum. A real runtime artifact, build-time checksum and actual
   start/readiness/stop probes are still required. The agent store manages external CLIs;
   it does not make them inference backends.
4. **No code-signing certificate.** Installers are unsigned, so SmartScreen warns.
   [docs/SIGNING.md](docs/SIGNING.md) has the runbook; credentials and commercial signing
   conditions are external.
5. **The phone UI has not been used on a physical phone.** Protocol, same-origin serving,
   browser cryptography and grant flows are tested; the touch interface is not.
6. **API-key persistence is platform-dependent.** The desktop shell seals keys with the OS
   keystore; headless `serve.ts` uses an AES-256-GCM key file beside the database. The
   headless key file protects a copied `credentials.json`, not a process already running
   as the same user. An unavailable keystore keeps keys in memory for that session.
7. **No skill marketplace, directory watcher or auto-update.**
8. **Trademark clearance and legal review are not done.** `docs/COMMERCIAL.md` is the
   decision document; a repository check cannot settle those questions.

---

## 6. Compliance position

This is an independent implementation. The capability specification was frozen in
`docs/spec/FUNCTIONAL-SPEC.md`; research material lives outside the repository.

- `scripts/compliance-check.mjs` fails on forbidden identifiers, unattested or disallowed
  dependencies, missing records, or a built-in catalogue entry the product may not point
  people at. The current gate passes over 223 files, 15 declared dependencies and eight
  catalogue entries.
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
