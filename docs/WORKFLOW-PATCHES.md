# Workflow patches waiting to be applied

The automation that maintains this repository cannot edit
`.github/workflows/` (the GitHub App has no workflows permission), so
workflow changes are prepared here as exact patches for the maintainer to
apply. Each entry says what is already enforced without it, so nothing below
is load-bearing for correctness today — applying a patch only moves the same
check earlier or makes it visible as its own CI step.

Delete an entry once it has been applied.

## 1. CI: run the behaviour suite with coverage thresholds, add the looma-node dry run as a step

**Status without this patch:** `pnpm run verify` already enforces the
85/75/80 coverage thresholds and runs the looma-node packaging dry run
(`scripts/verify-looma-node.mjs`), and the release workflow calls `verify`,
so no release can ship past either check. The CI `verify` job mirrors the
gate step by step and runs plain `pnpm run test`; the looma-node dry run is
still covered there through `tests/verify-chain.test.ts`, but the coverage
thresholds are not enforced on ordinary pushes until this patch lands.

**Patch** — in `.github/workflows/ci.yml`, `verify` job, replace the
Behaviour tests step:

```yaml
      - name: Behaviour tests
        run: pnpm run test
```

with:

```yaml
      - name: Behaviour tests (coverage thresholds enforced)
        run: pnpm run test:coverage

      - name: looma-node packaging dry run
        run: node scripts/verify-looma-node.mjs
```

Notes:

- `test:coverage` runs the same suite once through
  `scripts/run-coverage.mjs`, which passes `--experimental-test-coverage`
  and the 85/75/80 thresholds (declared in that script, pinned by
  `tests/verify-chain.test.ts`); measured locally at 94.95% lines / 84.49%
  branches / 91.68% functions (Linux, src excluding renderer), so the
  margin is wide. The Windows runner executes the Windows-only cases Linux
  skips, which moves the numbers slightly; if the first run lands under a
  threshold, that is a real signal to record, not a reason to lower the bar
  silently.
- The wrapper also absorbs a known Node/Windows race (Release #16): a
  grandchild the suite kills can leave an empty `NODE_V8_COVERAGE` file and
  Node fails the run with every test passing. Product code strips that
  variable from external-child environments, and the wrapper retries once
  only on that exact signature (zero failures + empty-coverage complaint);
  threshold misses and real failures never retry. This is not a silent
  skip — the retry is announced in the log and a second failure propagates.
- The cross-platform job intentionally does not run the suite; leave it as
  is.
- After applying, the comment at the top of `ci.yml` ("mirrors
  `pnpm run verify`") is true again for the coverage and node stages too.
