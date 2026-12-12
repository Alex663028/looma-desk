# Handover

What this is, how to run it, what has been verified, and what is honestly not done.

- **Product:** Looma Desk — a local-first desktop control plane for a team of AI agents.
- **Repository:** repair pass on branch `main`, HEAD `53b61af`; 215 tracked files. The working
  tree is intentionally dirty while these fixes are being verified; nothing in this pass has
  been committed. Tag `pre-fix-snapshot` is the tree as received.
- **Code:** 128 source files / 20,296 non-blank lines · 45 test files / 10,613 non-blank lines.
- **Tests:** 633 run, 633 passing, 0 failed, 0 skipped, 0 cancelled, 0 todo (2026-12-12) ·
  five TypeScript projects typecheck clean (`base`, `renderer`, `desktop`, `electron`/host,
  and `node` for the two ESM entry points).
- **Runtime:** state needs `node:sqlite` — Node 24 for source runs, Electron 45.4.1
  (Node 24.22.3) for the desktop app; `node scripts/verify-runtime.mjs` proves both.
- **Compliance:** `docs/compliance/EVIDENCE.md` maps every claim to the command that
  reproduces it; the legal items that remain are listed there too.
- **Artifacts:** `release/` now holds a **fresh build of this repair tree**: `dist:release`
  was re-run on 2026-12-12 (14:52–14:55) after the full source gate, and
  `SHA256SUMS.txt` was regenerated from those bytes. The strict artifact gate, the
  checksum gate and `sha256sum -c` all pass on them. They are still **unsigned**, and
  the tree is uncommitted, so the clean-checkout half of `verify:release` has not run.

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
from this tree on 2026-12-12 and pass the strict gate in §4; the ZIP and the portable
executable were both booted, and the installer was exercised end to end.
`release/win-unpacked/` is intermediate, git-ignored build output, not a deliverable.

Their SHA-256 values (`release/SHA256SUMS.txt`):

```
7ad932cb096fae19a5ea174413154cdd5fcb5feeab6f6e924e46bc0710f48452  Looma Desk-0.5.0-x64.exe
c095f03fa964527460441e93ab230527d3d6830e887cfd825af93c546136d47c  Looma Desk-0.5.0-x64.zip
1920d1db2d1edb631af2fe6e79f437ecf8fb247f1a1923b081aa15b6120ea4a9  Looma Desk-0.5.0-portable.exe
```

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

The current source gate was run on 2026-12-12 with Node v26.12.1 and pnpm 11.22.0.
Commands and dated evidence are in [VERIFICATION.md](VERIFICATION.md).

| Claim | Current evidence |
|---|---|
| Source gate | `pnpm run verify` — **PASS**: compliance over 220 files / 15 declared dependencies; runtime; isolated tests; five typechecks; icon |
| Behaviour suite | **633/633 passed**, 0 failed/skipped/cancelled/todo |
| Persistence safety | Fault-injected SQLite transactions, unchanged-row snapshots, adopted deletion baselines and restart recovery tests pass |
| Remote boundary | Canonical Ed25519 keys, session/device binding, signed-request shape and timestamp checks, nonce replay rejection, capability denial, revocation, proof throttling and audit coverage pass |
| UI and reachability | Store-level asynchronous feedback, draft preservation, centralized navigation, locale wiring, diagnostics redaction, mobile refresh and stable error-code recovery pass |
| Compiled bundles and final artifacts | **PASS** — `pnpm run verify:source` exit 0 (compliance 220/15, 633/633 tests, five typechecks, icon, main bundle 1196 KB, renderer 377 KB, bundle gate 14/14); `pnpm run dist:release` rebuilt all three artifacts; strict bundle, checksum and `verify-release --artifacts-only` gates PASS; the ZIP extracted outside the repo boots (`SMOKE PASS`, `/api/health` → `200 {"ok":true}`), the portable executable boots, and the NSIS installer installs and uninstalls cleanly |

Historical live-model, TLS, packaged-window and installer observations remain in
`VERIFICATION.md`, but they belong to the builds named there. They are not final-tree
acceptance evidence.

---

## 5. What is not done

1. **The built artifacts still need a committed tree before publication.** `release/` holds
   a fresh build of this working tree, but the tree itself is uncommitted, so
   `pnpm run verify:release` (clean-checkout mode) has not been run — it refuses a dirty
   checkout by design, and that refusal must not be weakened. Commit the intended files,
   rebuild, then run the strict gate before tagging.
2. **No final interactive-desktop observation for this tree.** Smoke mode proves Electron
   main/CommonJS loading, database/host startup, HTTP startup and renderer serving, and was
   re-run on the extracted ZIP and the installed app. A launched copy also answered
   `GET /` → 200, its JS asset → 200 and `GET /api/health` → `{"ok":true}`. No BrowserWindow
   was visually confirmed, no agent process was started, and nobody clicked through the
   installed app. Earlier window observations are historical.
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
  people at. The current gate passes over 220 files, 15 declared dependencies and two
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
   Done for this working tree (2026-12-12): source gate exit 0, `dist:release` rebuilt NSIS,
   ZIP and portable. **Re-run both after committing**, so the published bytes belong to a
   commit rather than a working tree.
2. ~~Run the strict artifact gate, generate `SHA256SUMS.txt`, and verify it with both the
   project tools and `sha256sum -c`.~~ Done: bundle gate, checksum gate and
   `sha256sum -c` are green on the rebuilt artifacts. Still open: `pnpm run verify:release`
   in clean-checkout mode (needs the commit above).
3. Launch the rebuilt desktop window; check `/api/health`, pane entry, language switching,
   remote enable/pair/grant/revoke, and persisted-state recovery.
4. Exercise the installer, portable executable and a physical phone.
5. Decide whether to ship a real optional runtime before advertising runtime readiness.
6. Complete signing, trademark and legal gates before commercial publication.
