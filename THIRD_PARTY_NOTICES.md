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

## Attribution

This is an independent implementation. It is not affiliated with, endorsed by, or
sponsored by any other agent-runtime or desktop-application project.
