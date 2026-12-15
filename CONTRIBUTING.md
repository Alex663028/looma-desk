# Contributing

## Ground rules

1. **Every change must pass the compliance gate.** Run `pnpm run compliance`
   before opening a change. It scans for forbidden identifiers, forbidden or
   unattested dependencies, and missing required files.
2. **Every change must keep `pnpm verify` green** (compliance + tests + typecheck).
3. **No upstream implementation source.** This project is a clean-room
   implementation. Do not paste, translate or paraphrase code, documentation
   wording, icons, copy or identifiers from any other agent-runtime or
   desktop-application project. See `docs/compliance/CLEAN-ROOM.md`.
4. **New dependencies need a license entry.** Add the package name and its SPDX
   license to `docs/compliance/FORBIDDEN-PATTERNS.json` → `dependencyLicenses`,
   and to `THIRD_PARTY_NOTICES.md`. Only permissive licenses are accepted.
5. **Traceability.** Each new file should map to a section of
   `docs/spec/FUNCTIONAL-SPEC.md` or state its own design rationale in a comment.

## Workflow

```sh
pnpm install
pnpm run verify        # source gate: compliance + runtime + quality gate + golden journey + tests + five typechecks + icon
pnpm run verify:source # also build UI/main and check the compiled bundles
```

The quality gate (`pnpm run quality`, changed files only; `pnpm run quality:all`
for the whole tree) checks formatting-style rules, the compliance scan and the
TypeScript projects affected by the change. Existing debt lives in
`docs/quality/ratchet-baseline.json`: a changed file may not exceed its recorded
counts, and `node scripts/quality-gate.mjs --update-baseline` only accepts a
baseline that shrinks. `pnpm run verify:golden` runs the canonical first-run →
configuration → group round → backup journey; `pnpm run verify:cdp` boots the
Electron shell with a hidden window and drives the renderer over loopback
DevTools (it needs a usable desktop session, and runs in CI on `windows-latest`).

`verify` never requires `dist/` or `release/`, so it works on a clean checkout.
Packaging runs its own strict post-build checks (`asar` payload, ZIP contents, runtime
leftovers and all three Windows artifacts). For a release from a clean, committed tree:

```sh
pnpm run verify:source
pnpm run dist:release
node scripts/checksum-release.mjs --require-all
pnpm run verify:release
```

For a focused run:

```sh
pnpm test            # all behaviour tests, in-process
pnpm run typecheck   # strict TypeScript
pnpm run compliance  # compliance gate only
pnpm run quality     # changed-file quality gate and affected typechecks
pnpm run verify:golden # canonical end-to-end journey
pnpm run verify:cdp  # hidden-renderer CDP check (needs Electron GUI)
```

## Spec changes

`docs/spec/FUNCTIONAL-SPEC.md` is **frozen**. Any behavioural change requires a
new version number plus a change-log entry explaining the reason, in the same
change that implements it.

## Commit messages

Conventional Commits: `type(scope): summary` — types `feat`, `fix`, `docs`,
`test`, `refactor`, `chore`, `build`, `perf`.

## Definition of done

1. Behaviour matches the spec and preserves the invariants (single assignee per
   work item, idempotent submissions, budget hard stop, local-first storage,
   default-deny remote access, auditability).
2. `pnpm run verify` passes.
3. Contracts are synchronised across `src/contracts`, `src/core`, `src/host`.
4. Docs updated when commands, behaviour or dependencies change.
5. Compliance checklist in `docs/compliance/CLEAN-ROOM.md` §7 still holds.
