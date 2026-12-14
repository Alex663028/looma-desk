# Review log — platform and environment

Volume 3 of 3. The index, the maps and the method note are in
[`../REVIEW.md`](../REVIEW.md).

What the machine and the shell did, rather than what the code did:

- `cmd.exe` on Windows parses the finished command line after quoting has been applied,
  which let a quoted argument start a second command (2026-11-30).
- A live pass against a real OpenAI-compatible provider, with the key kept in memory
  and never written to disk (2026-12-13).

Sections are in the order they were written and keep their dates as titles.

## 2026-11-30 follow-up: cmd.exe argument injection (fixed)

The agent-store work added a path that runs a `.cmd`/`.bat` shim through cmd.exe,
because `execFile` cannot spawn one (EINVAL). Arguments were quoted, which is not
enough: cmd.exe parses the finished line **after** the quoting is applied, so `"`,
`&`, `|`, `<`, `>`, `^` and `%` can still start a second command.

Reproduced on this machine, end to end through `AgentInstaller.installedVersion()`:

```
versionArgs: ['--version" > "C:\\path\\OWNED.txt']
```

`validateEntry` accepted that entry (only `binary` and `packageName` were checked),
and the argument wrote the file. Any catalog file the person drops in
`docs/agent-catalog.example.json` form, or any agent CLI whose name resolves to a
`.cmd` shim, was therefore a command-execution channel. The same shape escapes a
`%*` shim (npm, pnpm, yarn) and a `%~1` shim differently, so no single escaping
scheme holds — verified by trying all four quoting conventions against both shim
kinds, including Node's own `shell: true`, which splits at spaces.

Fix, in two layers:

- `catalog.ts` exports `isSafeArgument()` and `validateEntry` refuses an entry whose
  `binary` or `versionArgs` contain a character cmd acts on. Real arguments are
  unaffected: flags, scoped package names, and paths with spaces and backslashes
  all stay legal.
- `ProcessRunner.run()` refuses the same set before creating a process, so a caller
  that builds its own argument list cannot bypass validation. The shim path now uses
  `spawn(cmd, [...], { windowsVerbatimArguments: true })` instead of `exec`, because
  `exec` runs the line through a second cmd.exe and cmd would parse twice.

Two earlier tests asserted the insecure behaviour (`say "hello"` "survives the
hop"). They now assert refusal, and `agent-catalog-user.test.ts` covers the
validation layer. `node --test` is green: 406 passing, 1 skipped.

## 2026-12-13 — real-provider live pass (`Claude`)

ALEX supplied a live OpenAI-compatible endpoint and key, closing the "API keys
against a real paid provider" item the final-audit section left open. The endpoint
is `api.agnes-ai.cn`; the model used was `agnes-3.0-flash`.

The pass added `scripts/smoke-model-real.mjs` (`pnpm run verify:live:real`). It
registers a provider through the same local API the UI uses, discovers models,
probes the endpoint, binds one of two agents to the model, runs a round, and checks
that the bound agent's answer and the provider's token counts reached the ledger
while the unbound agent still used the offline mock. Measured: 13 models listed,
probe 536 ms, round completed, 90 input / 5 output tokens, 3 provider HTTP calls.

Secrets handling is part of the check, not an afterthought:

- the key comes only from `LOOMA_LIVE_API_KEY`; there is no fixture, default or
  fallback key in the script or repository;
- it enters the host's in-memory credential store and is never written to disk;
- errors and the JSON report are scrubbed, and the script aborts instead of
  printing a report that still contains the key.

Also re-run in this pass: `pnpm run verify:live` (local fake-endpoint model path,
remote revocation and mobile grant flows) and `smoke-security-live.mjs` (401s,
five `403`s then `429`, context trimming). All passed. The source gate now scans
229 files and still runs 702/702 tests.

Still open, and unchanged by this pass: a physical phone, code signing, and the
legal/registry items in `docs/compliance/EVIDENCE.md` §2.
