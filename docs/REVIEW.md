# Review log — index

A record of what a sceptical read of this codebase found, what was fixed, and what
was deliberately left. Written so the next person does not have to rediscover it.

Method: read the code with two questions — *what does this actually cost?* and *does
the documentation match the behaviour?* — then measure before believing.

The log outgrew a single file (1,756 lines), so it is kept in three volumes by subject.
Every section lives in exactly one volume, with its text and its finding numbers
unchanged. This file is the map; it does not repeat the text.

| volume | sections | findings | what it holds |
| --- | ---: | ---: | --- |
| [`review/CODE-DEFECTS.md`](review/CODE-DEFECTS.md) | 20 | 71 | findings in code and behaviour, their fixes, and the feature passes built on them |
| [`review/BUILD-AND-RELEASE.md`](review/BUILD-AND-RELEASE.md) | 4 | 6 | packaging, distributables, release gates, build provenance, runtime download |
| [`review/PLATFORM-AND-ENVIRONMENT.md`](review/PLATFORM-AND-ENVIRONMENT.md) | 2 | 0 | Windows shell behaviour, the desktop session, git, a live-provider run |

Elsewhere the log is cited by number (`docs/REVIEW.md` item 63, items 68 and 69) or by
section title. The two maps below resolve every such reference.

## Sections

| section | findings | volume |
| --- | --- | --- |
| Fixed | 1–5 | code |
| Looked at, judged acceptable | — | code |
| What the review confirmed is sound | — | code |
| 2026-11-30 follow-up: cmd.exe argument injection (fixed) | — | platform & environment |
| 2026-11-30: rows above that are now out of date | — | code |
| 2026-11-30: further fixes | 6, 7 | code |
| 2026-12-02: budget loop, pricing and the phone pairing page | 8–14 | code |
| 2026-12-04 follow-up: phone identity pin and one round per group | 15–17 | code |
| 2026-12-07: the local API boundary was not one | 18–22 | code |
| 2026-12-07 (continued): medium and low severity | 23–27 | code |
| 2026-12-07: packaged build re-verified after the hardening | 28 | build & release |
| 2026-12-07: dispatch split, and the last low-severity items | 29, 30 | code |
| 2026-12-07: full distributable build | — | build & release |
| 2026-12-08: the deadline that outlived its work | 31, 31b, 32–35 | code |
| 2026-12-08 follow-up: review of the four commits | 36–41 | code |
| 2026-12-08: the review of the review | 42–44 | code |
| 2026-12-09: re-audit — desktop session, NSIS, portable, and git | 40–44 | build & release |
| 2026-12-12 — hardening pass: the wiring audit | 45–60 | code |
| 2026-12-12 — sequential repair pass | 61, 62, 63, 63, 64, 65, 66, 67 | code |
| 2026-12-12 — UI probe review: the 221-step click-through | 68, 69 | code |
| 2026-12-13 — store, models and runtime follow-up (`358bdeb` … `21a505c`) | 70 | code |
| 2026-12-13 — independent final audit (`codex`) | — | build & release |
| 2026-12-13 — Orca study and live agent activity (`Claude`) | — | code |
| 2026-12-14 — re-review of the seven Orca capabilities (`Claude`) | — | code |
| 2026-12-15 — Orca follow-up: quality ratchet, hidden CDP check, golden journey (`Claude`) | — | code |
| 2026-12-13 — real-provider live pass (`Claude`) | — | platform & environment |

## Findings

`—` in the date column: the finding belongs to the original, undated review. A number
that appears twice is listed twice; see the next section.

| # | finding | date | volume |
| ---: | --- | --- | --- |
| 1 | Saving was quadratic — the worst finding | — | code |
| 2 | A budget hard stop could never be lifted | — | code |
| 3 | The icon was not part of the build | — | code |
| 4 | Rendering the transcript was quadratic | — | code |
| 5 | Stale test expectation after the persistence change | — | code |
| 6 | The credential card promised a restart the key would not survive | 2026-11-30 | code |
| 7 | Two controls that rendered but did nothing | 2026-11-30 | code |
| 8 | "Budget exhausted. Raise it to continue." — with no way to raise it | 2026-12-02 | code |
| 9 | The pre-inference cost estimate was a flat $0.01 | 2026-12-02 | code |
| 10 | Adapter failures told the person nothing | 2026-12-02 | code |
| 11 | The phone pairing page paired with a stale key | 2026-12-02 | code |
| 12 | The desktop gateway never served the phone UI | 2026-12-02 | code |
| 13 | Two HTTP helpers had drifted across three servers | 2026-12-02 | code |
| 14 | The renderer's default flipped: sandbox on, evidence-gated opt-out | 2026-12-02 | code |
| 15 | The phone trusted a new computer identity on every handshake | 2026-12-04 | code |
| 16 | Two rounds could run in the same group | 2026-12-04 | code |
| 17 | A revoked phone session looked like an empty account | 2026-12-04 | code |
| 18 | The API token was published in the document it protected | 2026-12-07 | code |
| 19 | Loopback without Host validation is not a trust boundary | 2026-12-07 | code |
| 20 | The HTTP surface took every channel, including desktop-only ones | 2026-12-07 | code |
| 21 | `JSON.stringify` does not escape `</`, so the injected script could be closed | 2026-12-07 | code |
| 22 | `verify:bundle` failed on a tree that had simply not run `dist` | 2026-12-07 | code |
| 23 | One transient crash disabled the renderer sandbox forever | 2026-12-07 | code |
| 24 | `suggestion` claimed "npm not found" on machines where npm answered | 2026-12-07 | code |
| 25 | Pairing codes used `Math.random()` | 2026-12-07 | code |
| 26 | The remote gateway echoed internal error text | 2026-12-07 | code |
| 27 | `certificateCovers()` claimed more than it did | 2026-12-07 | code |
| 28 | The packaged app appeared to exit silently — it was the shell, not the build | 2026-12-07 | build & release |
| 29 | `AppHost.handle()` was one switch with 47 arms | 2026-12-07 | code |
| 30 | `.smoke/` had accumulated 33 files from earlier sessions | 2026-12-07 | code |
| 31 | A deadline kept the process alive after nobody was waiting | 2026-12-08 | code |
| 31b | The regression test reproduced the hang it was catching | 2026-12-08 | code |
| 32 | The startup notice was injected into a document whose policy forbade it | 2026-12-08 | code |
| 33 | Moving the token to a URL fragment moved it into the log file | 2026-12-08 | code |
| 34 | One bad request could end the process | 2026-12-08 | code |
| 35 | `usage.summary` answers `byAgent` with group data | 2026-12-08 | code |
| 36 | The token redaction covered one of three log sites | 2026-12-08 | code |
| 37 | An undated sandbox marker was a permanent downgrade behind a TTL | 2026-12-08 | code |
| 38 | `isSameOrigin()` is a Host allow-list, and `Origin: null` was untested | 2026-12-08 | code |
| 39 | The "never a half" marker test did not test atomicity | 2026-12-08 | code |
| 40 | The smoke report was the last unguarded sink, and `main.ts` kept a third copy | 2026-12-08 | code |
| 41 | An undated marker whose date cannot be written was still a permanent downgrade | 2026-12-08 | code |
| 42 | A security test that failed one run in four | 2026-12-08 | code |
| 43 | The sandbox startup order was the only untested part, and it was the part that mattered | 2026-12-08 | code |
| 44 | A marker that could not be written became a silent restart loop | 2026-12-08 | code |
| 40 | The "no interactive desktop" assumption was wrong | 2026-12-09 | build & release |
| 41 | NSIS builds, but only from an ASCII output path | 2026-12-09 | build & release |
| 42 | The portable build works from an ASCII path | 2026-12-09 | build & release |
| 43 | `git` is absent but the repository state is readable | 2026-12-09 | build & release |
| 44 | `src/host/serve.ts` shutdown could kill the process | 2026-12-09 | build & release |
| 45 | The packaged desktop could not start remote access | 2026-12-12 | code |
| 46 | Remote was read-only for ever | 2026-12-12 | code |
| 47 | Memory was never injected, and its audit log was dead code | 2026-12-12 | code |
| 48 | A pairing code registered a device that could never connect | 2026-12-12 | code |
| 49 | Cost was zero whenever a provider omitted usage | 2026-12-12 | code |
| 50 | `gpt-4o-mini-2024-11-20` was priced as `gpt-4o` | 2026-12-12 | code |
| 51 | Every turn carried its instruction twice | 2026-12-12 | code |
| 52 | A whole round lived in memory only | 2026-12-12 | code |
| 53 | The offline mock put invented money in the Usage pane | 2026-12-12 | code |
| 54 | `byAgent` was the group ledger under a different name | 2026-12-12 | code |
| 55 | The unauthenticated handshake had no ceiling | 2026-12-12 | code |
| 56 | `local-gateway.ts` was dead code with a bypass in it | 2026-12-12 | code |
| 57 | Migrations were derived from the live DDL | 2026-12-12 | code |
| 58 | The installer confirmation was renderer-only | 2026-12-12 | code |
| 59 | Smaller corrections | 2026-12-12 | code |
| 60 | The checksum file could not be verified outside Windows | 2026-12-12 | code |
| 61 | Source verification depended on artifacts that did not exist yet | 2026-12-12 | code |
| 62 | A failed SQLite transaction advanced the writer's idea of reality | 2026-12-12 | code |
| 63 | The local API answered unknown and wrong-method paths with the app shell | 2026-12-12 | code |
| 63 | The remote boundary checked types that JSON could not guarantee | 2026-12-12 | code |
| 64 | “Every denied action is audited” was not true on the failure paths | 2026-12-12 | code |
| 65 | Asynchronous UI failures were either invisible or erased a draft | 2026-12-12 | code |
| 66 | Several controls and surfaces were reachable only by accident | 2026-12-12 | code |
| 67 | Desktop navigation and smoke evidence claimed too much | 2026-12-12 | code |
| 68 | The command palette ran a different command than the row it showed | 2026-12-12 | code |
| 69 | `data-theme="undefined"` was written for the system theme | 2026-12-12 | code |
| 70 | Four places where the code trusted an implicit answer | 2026-12-13 | code |

## Numbers that occur twice

Two batches of the log used numbers that had already been taken: 40–44 in the
2026-12-09 re-audit, and 63 twice inside the 2026-12-12 sequential repair pass.
Nothing was renumbered — existing references use these numbers — so the date, and the
title, tell them apart:

| # | date | finding | volume |
| ---: | --- | --- | --- |
| 40 | 2026-12-08 | The smoke report was the last unguarded sink, and `main.ts` kept a third copy | code |
| 40 | 2026-12-09 | The "no interactive desktop" assumption was wrong | build & release |
| 41 | 2026-12-08 | An undated marker whose date cannot be written was still a permanent downgrade | code |
| 41 | 2026-12-09 | NSIS builds, but only from an ASCII output path | build & release |
| 42 | 2026-12-08 | A security test that failed one run in four | code |
| 42 | 2026-12-09 | The portable build works from an ASCII path | build & release |
| 43 | 2026-12-08 | The sandbox startup order was the only untested part, and it was the part that mattered | code |
| 43 | 2026-12-09 | `git` is absent but the repository state is readable | build & release |
| 44 | 2026-12-08 | A marker that could not be written became a silent restart loop | code |
| 44 | 2026-12-09 | `src/host/serve.ts` shutdown could kill the process | build & release |
| 63 | 2026-12-12 | The local API answered unknown and wrong-method paths with the app shell | code |
| 63 | 2026-12-12 | The remote boundary checked types that JSON could not guarantee | code |

`VERIFICATION.md` cites "item 63" for local API path probing; that is the first of the
two: *The local API answered unknown and wrong-method paths with the app shell*.
"Items 68 and 69" are the UI probe pass, and "items 45–59" are in the 2026-12-12
hardening pass; neither number is reused.

## Sections that cross a subject

- **`Fixed`** (code) holds item 3, which is about the build: the icon was generated but
  no script called it.
- **`2026-12-07: dispatch split, and the last low-severity items`** (code) holds item 30,
  about `.smoke/` accumulating output from earlier sessions.
- **`2026-11-30 follow-up: cmd.exe argument injection`** (platform & environment) is a
  security defect; it is filed with the platform because cmd.exe's parsing on Windows is
  its subject.
- **`2026-12-09: re-audit — desktop session, NSIS, portable, and git`** (build & release)
  carries items 40 and 43, which are facts about the machine, and item 44, a code
  defect; NSIS and the portable output are its subject.
- **`2026-12-13 — independent final audit`** (build & release) also covers the store and
  the runtime's global installs; the archive validation and the build provenance are the
  substance of it.

