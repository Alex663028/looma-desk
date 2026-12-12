# Clean-room record — Looma Desk

> This record exists so that compliance is **demonstrable**, not merely asserted.

## 1. Legal baseline

Copyright protects **expression** (source text, documentation wording, icons, copy,
and original naming or structure). It does **not** protect functionality, ideas,
algorithms, system architecture, interface protocols or data formats.

- US Copyright Act §102(b) — idea/expression dichotomy.
- PRC《计算机软件保护条例》Article 6 — protection does not extend to ideas,
  processing, operating methods or mathematical concepts used to develop software.

A Business Source License is additionally a **contract**. Copying licensed material
and later rewriting it can still be a breach. Therefore compliance here depends on
**process separation**, not on renaming variables.

Trademarks and brands are protected independently and are not granted by any future
license conversion.

## 2. Two-phase separation

### Phase A — Observation (completed 2026-11-25)

- Only public metadata, license texts, file-tree paths and MIT-licensed documentation
  were read. **No implementation source file from the BSL reference repository was
  read, copied or quoted.**
- Outputs are research records stored **outside this repository**, in the
  separate research directory (compliance notes, second-runtime notes, plan).
- The only artefact carried across the boundary is
  `docs/spec/FUNCTIONAL-SPEC.md` — a frozen, capability-level specification that
  contains no code, no upstream identifiers and no copied wording.

### Phase B — Implementation (this repository)

- This repository started **empty**. No fork, no clone, no cherry-pick, no vendored
  directory from any upstream repository.
- Implementers work only from the frozen spec, public standards and permissive
  dependencies.
- All domain vocabulary, package names, IPC channel names, error codes,
  environment prefixes, file names and icons are independently created here.
- Research material is kept in a separate directory and must never be placed in
  this repository, loaded into a retrieval index, or pasted into a model prompt
  that generates implementation code.

### Boundary artefact

| Artefact | Location | Role |
|---|---|---|
| Frozen spec | `docs/spec/FUNCTIONAL-SPEC.md` | The single permitted upstream-facing input |
| Research records | outside this repository | Evidence of what was observed |
| This repository | `looma-desk/` | Independent implementation |

## 3. Evidence chain

| Evidence | Location / method |
|---|---|
| Upstream fetch log and timestamps | `shell-study/recon.md`, research notes |
| Upstream file-tree snapshot | outside this repository, in the research directory (2,802 entries, truncated=false) |
| Spec version history | `docs/spec/FUNCTIONAL-SPEC.md`, frozen v1.1 |
| Empty-repository commit history | this repository, created from scratch — the published tree carries a restarted history: baseline `033d4d7`, see `VERIFICATION.md` |
| Role separation | Phase A and Phase B performed by separate agent sessions |
| Independent, re-runnable evidence | `docs/compliance/EVIDENCE.md` — one row per claim, with the command that reproduces it |
| SBOM / dependency attestation | `docs/compliance/FORBIDDEN-PATTERNS.json` → `dependencyLicenses`, `THIRD_PARTY_NOTICES.md` |
| Automated gate | `scripts/compliance-check.mjs`, run on every change |

## 4. Automated gate

`node scripts/compliance-check.mjs` verifies:

1. No forbidden identifier, brand string, package name, route prefix or proprietary
   constant appears anywhere in the repository.
2. No dependency is on the forbidden-dependency list.
3. Every declared dependency has an attested permissive license.
4. All required compliance files exist.

A failure exits non-zero and must be fixed before a change is accepted.

## 5. Licensed material that IS permitted

- The MIT-licensed plugin SDK of the BSL reference project (not used in M1).
- The MIT-licensed upstream agent runtime, **invoked as a separate process** through
  its public protocol; never copied in. If any of its code is later vendored, the MIT
  notice must be retained in `THIRD_PARTY_NOTICES.md`.
- Public standards: HTTP, JSON-RPC, WebSocket, Markdown/YAML frontmatter, SQL,
  OpenRPC, JSON Schema.
- Permissive third-party libraries listed in `THIRD_PARTY_NOTICES.md`.

## 6. Explicitly not relied upon

- No future license conversion date is used as a present-day commercial right.
- No trademark or brand of any upstream project is used.
- No upstream documentation text is copied, translated or paraphrased into this
  repository.

## 6a. Final evidence (end of implementation)

> Figures below were recorded on the build machine before the tree was copied for
> publication. The published copy restarts git history, so "82 commits / 170 tracked
> files" cannot be re-verified here — the *current* tree reports its own numbers in
> `EVIDENCE.md` and the latest dated section of `VERIFICATION.md`. Counts are measured
> again after each repair pass because uncommitted source changes change them. Where a
> claim is not reproducible in this tree it is marked as such rather than restated.

| Fact | Value |
|---|---|
| Repository | history recorded at implementation end: 82 commits on `main`, 170 tracked files, clean working tree |
| Implementation size | 100 source files / 14,479 lines; 30 test files / 4,946 lines (implementation start) |
| Verification | Complete isolated behaviour suite passing (2026-12-12 repair: 635/635); 5 TypeScript projects typecheck; compliance gate green over the current scanned files / 15 declared dependencies |
| Dependencies | every one MIT or Apache-2.0, listed in `THIRD_PARTY_NOTICES.md` and attested in the gate rules |
| Upstream code used | **none** — no file, snippet, comment, string, icon or identifier from the BSL project |
| Research material location | outside this repository (`shell-study/`) — not included, not indexed, not shipped |
| Gate catches | the gate rejected this repository's own build twice during development (an upstream identifier in a doc, and Chromium licence text inside an extracted distribution), which demonstrates it is actually enforced |

## 7. Pre-launch checklist

Engineering items are now automated and pass; they are listed with the command that
keeps them true. Legal items cannot be closed by this repository and stay open.

- [x] No upstream identifier or dependency reached the tree — `node scripts/compliance-check.mjs`
- [ ] No byte-identical or near-identical file against a supplied upstream tree — `node scripts/similarity-check.mjs --against <path>` (the upstream tree is deliberately absent, so this can only be ticked by the reviewer who has it)
- [x] Claims re-runnable with a command — `docs/compliance/EVIDENCE.md`
- [ ] Trademark clearance for the chosen product name and `app.looma.desk` — CNIPA class 9 + 42 first, then any export market
- [ ] Independent legal review of this record and the spec boundary — counsel, reading the Phase-A notes held outside this tree
- [ ] Similarity review performed by a reviewer (not the implementer) on the real upstream checkout — this is the same item as the unticked box above
- [ ] Full dependency license scan on the installed tree — `pnpm licenses list --prod --long`, once per release
- [ ] Confirm no research material entered the implementation tree — diff `shell-study/` against this tree

> This is engineering compliance documentation, not legal advice. Items 4–8 gate a
> release; none of them can be closed by running a command in this repository.
