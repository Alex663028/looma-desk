# Third-party notices

All dependencies below are installed and verified. Only permissive licenses are
accepted; `node scripts/compliance-check.mjs` enforces the allowlist in
`docs/compliance/FORBIDDEN-PATTERNS.json`.

## Runtime dependencies

| Component | Version | License | Use |
|---|---|---|---|
| React | 19.3.1 | MIT | Renderer UI |
| react-dom | 19.3.1 | MIT | Renderer DOM bindings |
| selfsigned | 5.5.0 | MIT | Generates the local TLS certificate for the remote gateway |

## Build and test dependencies

| Component | Version | License | Use |
|---|---|---|---|
| TypeScript | 5.9.3 | Apache-2.0 | Type checking, renderer compile |
| vite | 7.3.8 | MIT | Renderer bundle |
| esbuild | 0.28.2 | MIT | Bundles the Electron main process into CommonJS |
| rollup | 4.68.8 | MIT | Bundler used by Vite |
| @vitejs/plugin-react | 5.2.0 | MIT | React transform for Vite |
| @types/node | 24.19.2 | MIT | Node type declarations |
| @types/react | 19.3.0 | MIT | React type declarations |
| @types/react-dom | 19.3.0 | MIT | React DOM type declarations |
| electron | 45.4.1 | MIT | Desktop shell runtime (types only; binary not downloaded) |

## Planned (installer packaging, M5)

| Component | License | Use |
|---|---|---|
| electron-builder | MIT | Installer packaging |
| electron-updater | MIT | Signed auto-update |

## Platform facilities used (no dependency, no license)

- `node:sqlite` — SQLite storage built into Node 24.
- `node:http` / `node:net` — loopback UI server and gateway.
- `node:test` — test runner.
- Node's native TypeScript stripping — runs `.ts` sources directly.

## Public standards used

HTTP, JSON, JSON-RPC, WebSocket, Markdown with YAML frontmatter, SQL, semantic
versioning, ES modules.

## Optional external agent runtimes

A permissively licensed agent runtime may be invoked as a **separate process**
through its public protocol. No runtime code is vendored in this repository. If any
such code is vendored later, its copyright notice and license text must be added
here before release.

## Agent CLIs installed through the store

The store can install agent command-line tools published by their own vendors
(Claude Code, Codex CLI, Gemini CLI, OpenCode, Qwen Code, Kimi Code, Pi,
CodeBuddy). They are **not** part of Looma Desk and are **not** redistributed with
it:

- Looma Desk prefers the `npm` shipped with the private Node.js runtime it
  downloads and falls back to the machine's `npm`/`pnpm`/`yarn` only when that
  runtime is unavailable. Global installs are pinned to app-owned runtime
  directories — `--prefix` for npm; `PNPM_HOME=<runtime>/pnpm` plus
  `--global-bin-dir=<runtime>/pnpm/bin` on install for pnpm; and
  `YARN_GLOBAL_FOLDER=<runtime>/yarn-global`/`YARN_PREFIX=<runtime>` for yarn. The pnpm
  bin directory is prepended to PATH for that command because pnpm 10+ requires it.
  `pnpm remove --global` does not accept a custom bin flag; removal cleans
  `PNPM_HOME/bin`, so install and removal use the same shim directory. After a successful
  uninstall the manager's home is removed only when no other package remains, and yarn's
  shared `<runtime>/bin` only when it is empty. When the private runtime is unavailable,
  a system npm falls back to its own probed global prefix. A system pnpm or yarn is
  still pinned under the app runtime root whenever one is configured; only when no
  runtime root exists does a system manager use its own global prefix. The package
  code, install scripts and future updates come from its publisher and run with the
  current user's permissions.
- Each CLI keeps its publisher's license. Catalog entries name the tool; they do
  not grant rights. Some publishers use proprietary or vendor-specific terms
  (for example Claude Code and CodeBuddy); check each publisher's current license
  and commercial-use terms before redistribution or commercial deployment.
- Package names, versions, minimum Node.js versions, flags and license terms can
  change or be discontinued by their publishers at any time. The store offers a
  best-effort install recipe, without warranty, and is not responsible for a
  third-party CLI's behavior. Unverified entries are marked and require explicit
  confirmation.

See `docs/COMMERCIAL.md` §4.1 for the operator-facing version of this statement.

## Attribution

This is an independent implementation. It is not affiliated with, endorsed by, or
sponsored by any other agent-runtime or desktop-application project.
