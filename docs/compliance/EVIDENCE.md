# Evidence index — what can be re-checked, and what needs a person

`CLEAN-ROOM.md` states the position. This file makes each claim **re-runnable or
explicitly unverifiable**. If a row cannot be reproduced, the row is wrong and should
be deleted rather than argued with.

Every command is run from the repository root. Nothing below needs network access
except the dependency audit, which reads the installed tree.

## 1. Reproducible in this tree

| Claim | Command | What it proves |
|---|---|---|
| No upstream identifier, brand, route prefix or proprietary constant is present | `node scripts/compliance-check.mjs` | 206 files scanned against `FORBIDDEN-PATTERNS.json`; 14 declared deps attested |
| Every dependency is permissively licensed | `node scripts/compliance-check.mjs` (same gate, dependency section) | declared licence per dependency, cross-checked against `THIRD_PARTY_NOTICES.md` |
| Required compliance files exist | `node scripts/compliance-check.mjs` | the records this file depends on are not missing |
| No upstream source was vendored or copied byte-for-byte | `node scripts/similarity-check.mjs --against <upstream-tree>` | SHA-256 per file plus shared 7-token shingles; exits non-zero when a file is identical or ≥20 % shared |
| The application is its own implementation, and it works | `pnpm run verify` | compliance, runtime capability, 538 tests, 5 strict typechecks (`src/host` and the two ESM entry points are covered), icon, bundle |
| Storage has no native addon | `node scripts/verify-runtime.mjs` | `node:sqlite` present in both the host Node and the pinned Electron (Node 24.22.3 inside Electron 45.4.1) |
| The packaged app is buildable from this tree | `pnpm run dist:dir` | produces `release/win-unpacked/Looma Desk.exe` and `app.asar` (~1.6 MB) from source |
| The packaged app starts, opens a window and answers its own API | `LOOMA_VERIFY_RUN_PACKAGED=1 node scripts/verify-desktop-bundle.mjs`, then launch and `GET /api/health` | window title `Looma Desk`, health `200 {"ok":true}` — recorded 2026-12-12 in `VERIFICATION.md` |
| Remote access is off until asked for, then authenticated per device | `node scripts/smoke-remote-live.mjs` | pairing, signed requests, `401 device was revoked` on the next call, audit with 1 denied / 6 allowed |
| A paired phone cannot write without a granted capability | `node scripts/smoke-mobile-live.mjs` | `403 capability not granted`, then success after the grant; the grant now has a product surface (`remote.grant` / **Allow sending**), not only a test call |
| Pairing is rate limited, context trimming is reported | `node scripts/smoke-security-live.mjs` | five `403` then `429`; trimmed tokens shown to the user |
| SHA-256 values published with the artifacts match the files, and the file is readable off Windows | `cd release && sha256sum -c SHA256SUMS.txt` | `OK` for all three artifacts. This is the command a downloader runs; `Get-FileHash` agrees with a BOM/CRLF file, `sha256sum -c` does not, which is how that defect was found |

## 2. Not reproducible here — engineering could not settle these

| Item | Why it cannot be closed in this tree | Who / how |
|---|---|---|
| Trademark clearance for the product name and `app.looma.desk` | Requires a register search, not a test | CNIPA (class 9 and 42) and, if selling abroad, USPTO/EUIPO; a name is not cleared by a repo check |
| Legal review of the clean-room boundary | A judgement about process, not a build artefact | Counsel reads `FUNCTIONAL-SPEC.md`, `CLEAN-ROOM.md` and the Phase-A research notes held **outside** this tree |
| Upstream-side similarity review | The comparison needs the upstream checkout, which is deliberately not in this tree | Counsel runs `scripts/similarity-check.mjs --against <path>` and reads flagged pairs side by side |
| Full installed-tree licence scan | `compliance-check.mjs` covers *declared* dependencies; transitive files are not enumerated | `pnpm licenses list --prod --long` on a machine with a complete install, reviewed once per release |
| Confirmation that no research material entered the tree | A statement about where files came from, not about their contents | Diff `shell-study/` against this tree; the gate can only catch known identifiers |
| A physical phone on the packaged build | No device in this environment; the protocol path is covered by `smoke-mobile-live.mjs` | Pair a real phone against `pnpm start:remote` and confirm the fingerprint comparison step |
| Code signing | Needs a certificate the project does not hold | `docs/SIGNING.md` lists the three routes; until then releases are unsigned and say so |
| macOS / Linux packaging | Built on Windows only; `electron-builder.yml` carries those targets but they are unexercised | Run `dist` on each platform in CI before claiming support |

## 3. What this file is not

Engineering evidence, not a legal opinion. Rows in section 1 answer "did the code do
what it says"; they do not answer "is this lawful to ship". Section 2 is the part that
gates a release, and none of it can be closed by running a command in this repository.
