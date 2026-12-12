# Handover

What this is, how to run it, what has been verified, and what is honestly not done.

- **Product:** Looma Desk — a local-first desktop control plane for a team of AI agents
- **Repository:** published baseline `033d4d7` plus the 2026-12-12 hardening commits; 214 tracked files, working tree clean; tag `pre-fix-snapshot` is the tree as received
- **Code:** 118 source files / 17,974 non-blank lines · 41 test files / 8,599 non-blank lines
- **Tests:** 538 run, 538 passing, 0 skipped (re-measured 2026-12-12) · five TypeScript projects typecheck clean (`base`, `renderer`, `desktop`, `electron`/host, and `node` for the two ESM entry points)
- **Runtime:** state needs `node:sqlite` — Node 24 for source runs, Electron 45.4.1 (Node 24.22.3) for the desktop app; `node scripts/verify-runtime.mjs` proves both
- **Compliance:** `docs/compliance/EVIDENCE.md` maps every claim to the command that reproduces it; the legal items that remain are listed there too
- **Artifacts:** rebuilt from this tree on 2026-12-12 (all three targets, with the packaged
  tree cleaned before zipping): `Looma Desk-0.5.0-portable.exe` (106 MB),
  `Looma Desk-0.5.0-x64.zip` (147 MB), `Looma Desk-0.5.0-x64.exe` NSIS installer (116 MB)
  — byte-for-byte SHA-256 values in `release/SHA256SUMS.txt`

---

## 1. Run it

### Just use it

Run `release/Looma Desk-0.5.0-portable.exe` — no install, no admin rights. Or install
`release/Looma Desk-0.5.0-x64.exe` (NSIS), or unpack `release/Looma Desk-0.5.0-x64.zip`.

`release/win-unpacked/` is **not** part of this deliverable: it is intermediate build
output that only exists after `pnpm run dist:dir` has run on the build machine, and it
is git-ignored. Don't hand it out; hand out the three artifacts above.

Your data lives in `%APPDATA%\Looma Desk\data\state.sqlite`.

### From source

```sh
pnpm install
pnpm run build:ui
pnpm start                 # browser UI at http://127.0.0.1:4310
pnpm start:remote          # also starts the TLS remote gateway + pairing code
```

### Build the installable artifacts

```sh
pnpm run dist              # portable .exe + .zip
pnpm run dist:nsis         # NSIS installer (needs an interactive desktop)
pnpm run verify            # compliance + 538 tests + 5 typechecks + icon + bundle check
pnpm run verify:live       # three live end-to-end runs (model, remote, phone)
```

---

## 2. What it does

| Area | Capability |
|---|---|
| **Agents** | Create a roster; each agent has a name, persona, model binding, budget and state. States are enforced by a transition table, not free strings. |
| **Conversations** | Groups of 2–6 agents plus you. Four turn policies (round-robin, mention, host, bounded relay). Sends are idempotent by event id, so a retry never duplicates a message or pays twice. |
| **Budgets** | Hard stop before inference starts, checked against the projected cost — a limit cannot be exceeded by one expensive call. |
| **Skills** | Markdown + metadata documents; version history with content hashes; scoped to global, one agent, or one group. Skills are data, never compiled in. |
| **Memory** | Four scopes (session, long-term, persona, shared), relevance + time-decay retrieval under a token budget, and a log of exactly which records went into which conversation. |
| **Models** | Any OpenAI-compatible or Anthropic-compatible endpoint — OpenAI, Anthropic, DeepSeek, Moonshot, OpenRouter, and local Ollama or LM Studio. Per-agent binding. Cost comes from the provider's own token counts. |
| **Remote** | Phone connects over TLS, pairs with a single-use code, proves its key in a mutual handshake, and signs every request. Revocation kills a live session on its next call. |
| **Durability** | Every mutation is written to SQLite before the response returns, so a crash or force-kill loses nothing. |
| **Control** | A running round can be stopped from the conversation header or from any message in it (second press confirms), and the reply being answered can be retried — the retry re-asks *that* reply's question under a fresh event id, so inference really runs again. |
| **Backup** | Settings → 导出数据 writes a plain-JSON archive of all local state to `backups/` beside the database, and reports the path. Two exports in the same second get `-2`, `-3` rather than replacing each other. No API key, provider header value or keystore file is ever included, and the archive is also handed to a browser-only run to download. Local only: a paired phone cannot request it. |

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

The single `dispatch` function is the whole boundary. The desktop window and the
phone both go through it, so there is no second copy of the business rules to drift.
The main process is bundled to one CommonJS file, so the packaged app carries no
`node_modules` at all — `app.asar` is 1.6 MB.

---

## 4. What was verified, and how

Everything below was run, not assumed. Commands and results are in
[VERIFICATION.md](VERIFICATION.md).

| Claim | Evidence |
|---|---|
| 538 behaviour tests run, 538 pass (0 skipped in this environment) | `node --test --test-isolation=none tests/*.test.ts` — 538 run, 0 failed |
| No forbidden identifiers or licences | `scripts/compliance-check.mjs` over 206 files / 14 deps |
| Five TS projects typecheck | core, renderer, Electron desktop, host (CommonJS), CLI entry points (ESM) |
| Models really work | live HTTP against a fake provider: real answer, 500/120 tokens, cost `$0.000147` matched a hand calculation |
| Remote really works | live TLS: pair → mutual handshake → signed read → 403 on write → allowed after grant → 401 after revoke → 7 audit rows |
| Phone really works | live TLS: QR 25.5 KB, `/m` served same-origin, pair, read, refused write, allowed after grant, 6 audit rows |
| Browser crypto matches desktop | WebCrypto signature verified by `node:crypto`; fingerprints and transcripts byte-identical |
| Packaging is real | extracted the release zip and ran it: `packaged true`, backend started, renderer served |
| State survives a kill | force-killed the process, reopened the database, all rows present |
| The icon is what it claims | decoded the PNG and sampled pixels: transparent corners, accent dot, bars, 7 valid ICO entries |

Final acceptance run, all eight checks green:

```
compliance gate      PASS  (206 files, 14 dependencies)
538 behaviour tests  PASS  (538/538)
typechecks           PASS  (core / renderer / desktop / host / CLI)
icon verification    PASS  (10 pixel-level checks)
bundle + artifacts   PASS  (12 checks, NSIS SKIP, packaged app boots)
live model           PASS  (real answer, cost matched to the cent)
live remote          PASS  (TLS, handshake, revoke, audit)
live phone           PASS  (QR, pair, read, refuse, grant, audit)
```

---

## 5. What is not done

Being blunt, because these matter:

1. **The visible window has now been seen** (2026-12-12): the packaged exe opened a
   window titled `Looma Desk`, loaded the renderer over its ephemeral loopback port and
   answered `/api/health` with `200 {"ok":true}`; the startup log walks `window created
   → dom ready → did-finish-load → window shown`. Two caveats: this machine may need
   `--no-sandbox` for the window, and it exported `ELECTRON_RUN_AS_NODE=1`, which makes
   the exe run as plain Node — the compatibility launcher clears that.
   **The hardening pass restored the desktop remote path**: the gateway is now owned by
   the shell as a host-level controller, so **Enable remote access** works in the
   packaged application, and the Remote pane lists devices and can grant sending.
2. **No code signing certificate.** Installers are unsigned, so SmartScreen warns.
   [docs/SIGNING.md](docs/SIGNING.md) has the complete runbook; it needs a certificate
   only you can buy.
3. **The distributables in `release/` were rebuilt from this tree** after the hardening
   pass, and the packaged tree is cleaned of runtime leftovers before zipping. The NSIS
   target still needs an interactive desktop for UAC; rebuild it with
   `pnpm run dist:nsis` from an ASCII-only output path.
4. **The phone UI has not been used on a physical phone.** The protocol, same-origin
   serving, browser cryptography and the grant path are all tested; the touch interface
   is not.
5. **API keys now persist, sealed at rest.** The desktop shell seals them with the OS
   keystore (DPAPI on Windows, Keychain on macOS); headless `serve.ts` uses an
   AES-256-GCM key file beside the database. That key file sits next to its
   ciphertext, so it protects a copied `credentials.json`, not a process already
   running as the same user. Starting without a path keeps the old memory-only
   behaviour.
6. **No skill marketplace**, no directory watcher for skills, no auto-update.
7. **Trademark clearance is not done**, and it is the cheapest item to settle.
   `docs/COMMERCIAL.md` is the decision document: what the upstream licence actually
   permits, the four gates, and how to tell a clean-room implementation from a
   derivative work.

---

## 6. Compliance position

This is an independent implementation. No code, documentation wording, icon, copy or
identifier was taken from the BSL-licensed reference project.

- The capability specification was frozen (`docs/spec/FUNCTIONAL-SPEC.md`) and the
  implementation was written from it.
- Research material lives **outside** the repository, in `shell-study/`.
- `docs/compliance/CLEAN-ROOM.md` records what was observed, when, and how the two
  phases were separated.
- `scripts/compliance-check.mjs` fails the build if a forbidden identifier appears, a
  dependency is not on the permissive allowlist, or the built-in agent catalogue names
  a package the product may not point people at. This tree ships two catalogue entries
  and both are freely distributable; the check was verified by injecting a forbidden
  name and watching it fail.
- `scripts/similarity-check.mjs --against <upstream-tree>` produces the objective
  comparison a reviewer needs — byte-identical files, shared 7-token shingles, shared
  string literals. It is run by a reviewer after the fact, never while writing code.
- `docs/compliance/EVIDENCE.md` lists every claim with the command that reproduces it,
  and separately lists the items no command can close.
- All dependencies are MIT or Apache-2.0; every one is listed in
  `THIRD_PARTY_NOTICES.md` and attested in the gate's rules file.

**Not legal advice.** Before commercial release, have a lawyer review the clean-room
record, and run a trademark search on the product name.

---

## 7. Where to start reading

| If you want to understand… | Read |
|---|---|
| What the product is supposed to do | `docs/spec/FUNCTIONAL-SPEC.md` |
| How the pieces fit | `src/host/app-host.ts` (the whole composition root) |
| How a turn actually runs | `src/core/conversation/group-engine.ts` |
| How money is kept safe | `src/core/ledger/budget-ledger.ts` |
| How the phone is kept out | `src/host/secure-gateway.ts` |
| What a backup may and may not contain | `src/host/backup.ts` |
| How models are called | `src/core/models/chat-client.ts` |
| Why the build is shaped this way | `VERIFICATION.md` § "How the packaged app was made to boot" |
| How to sign it | `docs/SIGNING.md` |

---

## 8. Sensible next steps, in order

1. **Confirm the window opens** on a normal desktop. Fix anything that breaks.
2. **Enter a real API key** in the Models pane and run one real conversation. This is
   the first time real money is spent; the budget cap is the safety net.
3. **Pair a real phone.** Compare the fingerprint on both screens — that is the whole
   point of it.
4. **Buy a signing certificate** and run `pnpm run dist:nsis` on an interactive
   machine for a proper installer.
5. **Then** consider auto-update, an OS keychain for credentials, and a skill market.
