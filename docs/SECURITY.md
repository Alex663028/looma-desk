# Security

What protects this application, and the trade-offs behind each choice. Read before
changing anything under `src/host/` or `src/core/remote/`.

## Threat model

Two boundaries matter, and they are different:

1. **The network.** A phone or another machine talking to this host.
2. **The local machine.** Another process running as the same user. Loopback is not
   an authorisation boundary — any local program can connect to `127.0.0.1`.

## Local API

The JSON API on loopback requires a **per-launch bearer token** (`x-looma-local-token`).

- Generated with `randomBytes(32)`, base64url, so 256 bits.
- Regenerated every launch, so a token captured from a previous run is useless.
- Compared with `timingSafeEqual`, so a wrong token cannot be recovered by timing.
- **Fails closed:** if no token is configured, requests are refused with 503 rather
  than allowed.
- `/api/health` is exempt from the token, because a supervisor that needs a secret to
  check liveness cannot do its job. It is still subject to the origin check below.

### Where the token lives

The token is **never written into the app shell document**. A document is served to
any caller that asks for it, so a token inside one is readable by every process on the
machine and protects nothing; that was true of this codebase until 2026-12-07.

It is delivered in the **URL fragment** instead (`#looma-token=…`). Browsers never
transmit a fragment to a server, so `GET /` cannot recover it. The desktop window
loads the tokenised fragment; `serve.ts` prints the tokenised URL once, to the person
who started it. `readLocalToken()` reads the fragment and falls back to an injected
global only so tests can supply one.

A fragment still ends up in anything that records a URL, and the desktop shell writes
`startup.log` to the user-data folder. Every logged line therefore goes through
`redactUrlToken()` inside `StartupLog.note()` — not at the individual call sites — so a
URL logged by a future failure path cannot write the credential out. That covers
`did-finish-load`, `did-fail-load`, and Electron's `loadURL` rejection message, which
embeds the failing URL verbatim.

### Origin validation

Binding to `127.0.0.1` stops a remote peer opening the socket; it does not stop a page
on the internet from resolving its own name to `127.0.0.1` and driving the API from
the victim's browser (DNS rebinding). Both checks are therefore required:

| Header | Requirement |
|---|---|
| `Host` | `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>` for the port actually served |
| `Origin` | absent (non-browser client), or equal to `http://` + one of those hosts |

A mismatch is answered `403` before the token is even examined.

### Surface

The API dispatches the channels written out in `LOCAL_API_CHANNELS`
(`src/host/web-server.ts`). That list is **not** a minimal subset: the renderer
itself is a client of this API, so today it covers the whole IPC contract —
excluding a channel the UI calls breaks the UI, as excluding the add-node
wizard's probe did in v0.7.0. The list is still written out rather than
derived, and a partition test forces every new contract channel into it or
into `LOCAL_API_EXCLUSIONS` with a reason, so widening the surface is always
a deliberate edit. A channel that is not listed answers `404`, with a message
that does not distinguish "unknown" from "not exposed here".

The trust model follows from that, and it is stated plainly: **whoever holds
the per-launch token has the local user's full authority over the app** —
every channel, including starting the TLS gateway, minting a pairing code,
writing credentials, installing code and exporting the whole dataset. The
boundary is the token's secrecy (fragment delivery, never in a document),
the loopback bind, and the Host/Origin checks — not the channel list. The
narrower, least-privilege surface is the remote gateway's capability table
(`src/host/secure-gateway.ts`), which excludes those sensitive channels
entirely for a paired phone.

One extra guard sits on the sensitive channels (`LOCAL_API_CONFIRM_CHANNELS`:
remote start/pairing/grant, credential set/clear, plugin/MCP/catalog/runtime
install, MCP approval decisions, toolchain directories, whole-dataset
export, update download/install): over this HTTP surface they additionally
require an explicit `{ confirm: true }` in the payload. That is not
authentication — a token holder can always send it — it stops the accidental
or replayed request from firing an effect that leaves the app's own state.

This raises the bar from "anything on this machine" to "anything that can read this
process's memory or observe the window's URL". It is not a defence against a process
running as the same user with debugging rights — nothing in user space is.

## Response hygiene

Every response carries:

| Header | Value | Why |
|---|---|---|
| `Content-Security-Policy` | `default-src 'self'; script-src 'self' 'nonce-…'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'` | no remote script, no embedding, no plugin or `<base>` surface |
| `X-Content-Type-Options` | `nosniff` | no content-type confusion |
| `Referrer-Policy` | `no-referrer` | the URL fragment never leaks through a referrer |
| `Cache-Control` | `no-store` | a tokenised document is never cached |

`style-src` allows `'unsafe-inline'` because React writes inline element styles. That
is a far smaller surface than script execution.

`script-src` carries a **per-document nonce** (`randomBytes(16)`, fresh for every
response). The host injects exactly one inline script into the shell — the startup
notice — and `'self'` alone does not permit an inline block. Without the nonce the
browser refuses to run it and the warning silently never appears; this was a real
regression, because the HTML assertion in the test suite passed (the tag was present)
while the policy forbade it. The nonce re-permits only the script this server writes.

Values injected into the shell are escaped with `scriptSafe()`: `<`, `>`, `&` and the
two Unicode line separators become `\u…`. `JSON.stringify` alone does not escape `</`,
so a value containing `</script>` would otherwise close the injected block.

Error responses never echo an exception message to the caller unless the error opts in
with `safeToDisplay: true` (caller mistakes such as an invalid skill document).
`displayableError()` in `src/host/http-util.ts` truncates that message to 400 characters,
and `classifyError()` in `src/host/error-format.ts` emits every other failure with a
fixed message and code. The detail goes to the server log: a message can name a file path
or a SQL fragment, and the response may be read by any local client.

### The token and the log

A fragment is never sent to a server, but it does reach anything that records a URL.
The shell logs `webContents.getURL()` on every load into `startup.log`, so the token is
passed through `redactUrlToken()` before it is written. Without that, moving the token
out of the document would only have moved the leak into a file that survives restarts.

### Requests cannot end the process

`send()` returns early when the response has already started, and both servers attach a
`.catch()` to their request handler. Before this, a failure on a path that had already
written headers raised `ERR_HTTP_HEADERS_SENT` inside the error handler; that unhandled
rejection terminates the process on Node 24. The remote gateway listens on `0.0.0.0` and
is reachable before pairing, so this is a denial-of-service surface closed, not just a
robustness fix.

## Pairing

A phone pairs with a short, human-typable code, which makes brute force the obvious
attack. Mitigations, all in `src/host/local-auth.ts`:

| Control | Value |
|---|---|
| Attempts per window | 5 |
| Window | 60 s |
| Lockout after the limit | 5 min |
| Code length | 8 characters from a 32-symbol alphabet |
| Code lifetime | 120 s, single use |
| Attempts per code | 10, after which the code is invalidated |
| Handshake attempts | 30 per peer per 60 s, then a 60 s lockout |
| Pending handshakes | capped at 128; sessions at 64 |

- Limiting is **per client address**, so one attacker cannot lock out everyone else.
- A successful pairing clears that client's counter.
- A code that is failed against ten times is destroyed, so rotating source addresses
  does not turn a short code into an unlimited guessing game.
- The unauthenticated `/handshake/hello` endpoint is limited separately and its pending
  table is capped: it has to be reachable before any session exists, which makes it the
  one place an anonymous peer can make the server sign and remember.
- Every valid hello consumes handshake budget, whether it later succeeds or fails.
  Successful hello handling no longer clears the counter. `/handshake/proof` checks and
  consumes the same per-peer handshake bucket.
- Expired attempts and lockouts in both limiters are pruned together at most once per
  minute, so addresses seen only once do not leave permanent map entries.
- Throttled pairing and handshake attempts are audited. Hello failure is audited, and
  successful challenge issuance is audited as allowed.
- Historical live check: five pairing `403`s, then `429` with `retryAfterMs`.

## Remote requests

- TLS with a locally generated certificate. The desktop QR is now a scannable
  `/m#offer=…` URL whose fragment carries the server key, fingerprint and short code.
  The phone verifies that offer against its own QR, refuses a different page origin,
  and keeps the per-device Ed25519 key/session in IndexedDB so a refresh is not a new
  device. Every later handshake must present the same server key.
  **Residual limit:** a browser cannot authenticate the initial HTML/JS before that
  page runs. On a hostile LAN, an active TLS man-in-the-middle can still serve a
  different script; QR pinning helps only when the user actually scans the desktop
  QR and does not accept a substituted certificate/URL. A fully hostile-network-safe
  client needs a native app or a real CA certificate.
- Mutual challenge-response on canonical Ed25519 SPKI public keys before any data moves.
  Desktop and browser validate the same encoding; duplicate live keys and re-pairing a
  revoked key are refused.
- A session is bound to both the device id and its public key. Every request must name
  that same signing device.
- Every request is signed over the channel plus a payload digest. The verifier checks
  that the envelope is an object, string fields are nonempty and bounded, and the
  timestamp is a nonnegative safe integer inside the allowed skew in both directions.
  Replayed nonces are refused and burned only after every other check succeeds.
- A paired device is **read-only** (`roster.read`, `group.read`, `artifact.read`).
  Sending requires `group.send`, which only the computer can grant, for a bounded time
  (15 minutes by default, one hour maximum), through the `remote.grant` channel that
  backs the Remote pane's **Allow sending** button. Before that channel existed the
  capability could not be granted at all, and the "ask on the computer" sentence
  pointed at nothing.
- The phone page is served with the same content-security policy as the local app
  (`default-src 'self'`, no inline script, `frame-ancestors 'none'`). The session
  token is a bearer credential, so a page without a policy would hand it to any
  injected script.
- Revocation takes effect on the next request, not at the next reconnect.
- The remote channel map is default-deny. Persistent-memory mutation is not exposed;
  the mobile audit read requires `roster.read`. Budget changes and emergency revoke
  require `approval.resolve`, not merely permission to send.
- A capability refusal returns the stable `capability-not-granted` code. The phone uses
  that code for one capability-snapshot refresh/retry instead of parsing translated
  prose. Any `401` invalidates its session; a partial refresh keeps stale rows but
  surfaces the failure.
- Every allowed *and* denied action is written to the audit log, including failed
  pairing/proof attempts, throttling, missing or mismatched sessions, unsigned or
  malformed requests, and probes of unexposed channels. Successful challenge issuance is
  audited. If dispatch fails after authorization, the earlier row is corrected to
  denied. Oversized bodies are audited once by the outer handler. Audit details use
  sanitized failure text rather than host filesystem or SQL detail. The live log keeps
  at most 5 000 rows, and rows older than 90 days rotate out as well; rotated rows are
  appended to `audit-archive.jsonl` beside the database (JSONL, rotated at 1 MiB, at
  most 5 files). A failed archive write is reported in host errors without failing the
  audited request.
- API-looking paths never fall through to the app shell. Static routing rewrites only
  `/`, `/m` and paths below `/m/`, using path-segment boundaries: `/models.js` is an
  asset, while `/pairing.js` is not the `/pair` endpoint. Missing assets remain `404`.

### Desktop navigation

The Electron shell accepts same-origin app navigation only after comparing parsed URL
origins and path segments; a string-prefix match is not enough. Popup windows are denied.
External navigation and popup URLs open outside the app only for `https:`, `http:` and
`mailto:`; the last is required because rendered Markdown deliberately supports email
links. Other schemes are blocked and logged with userinfo and query values redacted.

## Context budget

A long conversation is trimmed to a token budget (`src/core/conversation/context-budget.ts`)
before it reaches a provider, so a prompt cannot silently grow into a large bill or a
rejection. Two properties are deliberate:

- The **newest message is always kept** — losing it would lose the question.
- A **floor of recent turns** survives even when it alone exceeds the budget, because
  an empty prompt is worse than an oversized one.
- What was dropped is **reported**, so truncation is never invisible.

## Renderer sandbox

The renderer runs Chromium's sandbox **on by default except on Windows**. On
Windows it defaults off (`--no-sandbox`): real machines there exit before any
window or log appears when the sandbox cannot initialise, so the crash-signature
fallback below never fires and the desktop shortcut does nothing (observed
2026-12-28). `LOOMA_RENDERER_SANDBOX=1` forces it on. Elsewhere it only steps
off when there is a reason to:

- **Why not always off:** a machine where the sandbox cannot initialise costs one
  failed launch, not every launch. The old default (always `--no-sandbox`,
  `LOOMA_SANDBOX=1` to opt back in) silently weakened every install, including
  machines where the sandbox works.
- **How to opt out:** `LOOMA_RENDERER_SANDBOX=0`. `LOOMA_RENDERER_SANDBOX=1`
  (and the legacy `LOOMA_SANDBOX=1`) force it on; the current variable wins when
  both are set, so an old exported value cannot silently undo an explicit `0`.
- **Evidence, not guesswork:** only the observed pre-paint Windows
  `STATUS_BREAKPOINT` (`0x80000003`) signature retires the sandbox once, and only
  under the default policy. A generic crash, a post-paint failure, or an explicit
  choice stays on the diagnostic path. The decision lives in
  `src/shell/sandbox-policy.ts`, outside Electron so it is covered by tests.
- **What still isolates the renderer without it:** `contextIsolation: true`,
  `nodeIntegration: false`, no preload script, and a renderer whose only
  capability is HTTP to loopback. It cannot reach the filesystem, Node, or the
  database directly.
- **Marker:** the first eligible failure writes `renderer-sandbox-unavailable` in
  the data folder; later launches stay unsandboxed until it is removed or
  `LOOMA_RENDERER_SANDBOX=1` overrides it, and the notice is shown in the UI.
- **The marker expires after seven days.** One transient failure (a driver update, an
  antivirus scan at the wrong moment) must not downgrade a machine forever, so an
  expired marker is ignored and the sandbox is tried again; if it still cannot start,
  a new marker is written within one launch.
- **Every marker carries a `Recorded:` date, and the write is atomic.** A marker with
  no readable date — left by an older build, or truncated mid-write — is honoured once
  and then rewritten with a date, so the TTL applies from the next launch. Without that
  rewrite the "honoured once" rule would be an unlimited downgrade behind a timer that
  never fires; the relaunch path that writes markers cannot run while the sandbox is
  already off.

This is the weakest link in the current design and it is recorded here rather than
buried in a commit message.

## Secrets

- API keys never enter the database, the renderer, a log line or an export. The
  desktop shell seals each one with the OS keystore (`safeStorage`: DPAPI on Windows,
  Keychain on macOS) and writes only the sealed blob to `credentials.json`; the
  headless server seals with AES-256-GCM under `credentials.key`, or under a key kept
  outside the data directory via `LOOMA_CREDENTIAL_KEY` / `--credential-key <path>`.
  When no keystore is available the key stays in memory for the session and the
  credential card says "this session only" rather than promising a restart that will
  not happen.
- Device private keys never leave the host. The pairing identity is written owner-only
  (`mode 0o600` on POSIX); on Windows the profile ACL is the boundary, and the file is
  deliberately never part of a backup.
- Live pairing material is not written to disk. The headless server prints the code and
  the URL, and only writes a QR image when started with `--write-pairing`; those files
  are owner-only and removed on shutdown.
- The startup log records paths and states, never secret material. The API token is
  stripped from every logged line inside `StartupLog.note()`, because the token rides in
  the window URL's fragment and the shell logs URLs on load and on failure.

## Backup and export

`looma:backup.export` writes a plain-JSON **export of core state**, not a complete
restorable backup. It omits tasks, triggers, plugins, MCP servers, worktrees, session
refs and rate windows (see README). Because the file is often copied to a USB stick or
a cloud drive, its structural secret handling is a property of the builder:

- `src/host/backup.ts` produces a `BackupProvider` with a fixed field list. Provider
  `headers` are not copied at all — the registry documents their values as "secret
  refs or literals", and a literal is a live token.
- `user:password@` in a provider URL is stripped; the rest of the URL is kept so the
  provider is not silently lost.
- The credential file (`credentials.json`) and the key that seals it
  (`credentials.key`) are never read by this path. The host does not open them.
- What was left out is listed in the archive's own `redactions` array and shown in
  the settings card, so a person can see the omission rather than trust it.
- **Message bodies, skills and memories are exported verbatim and are not scanned for
  pasted credentials.** A key that a person typed into a chat or memory therefore
  appears in the export; redaction covers provider configuration, not arbitrary prose.
  Treat the export as sensitive as the conversation itself.
- The channel is deliberately **absent from `CHANNEL_CAPABILITY` in
  `secure-gateway.ts`**. A paired phone cannot request the whole dataset; the gateway
  refuses the channel and audits the attempt. `tests/backup.test.ts` asserts the
  omission so a future "convenience" addition fails the suite.
- Writing is temp-file-then-rename, so an interrupted export cannot leave a truncated
  file that looks complete; a second export in the same second gets a `-2` suffix
  rather than replacing the first.

## In-client updates

The update service (`src/host/update-service.ts`) only ever connects to this
repository's GitHub Releases: discovery follows the github.com
`releases/latest` redirect to learn the newest tag (the GitHub API is only a
fallback when the redirect cannot answer, 0.7.11), the installer and
`SHA256SUMS.txt` are fetched from trusted release URLs, redirects are
followed by hand and refused
unless every hop stays on https and a GitHub asset host, and the downloaded
installer must match its published SHA-256 before it can be installed. The
checksum file itself can be authenticated offline: when a release publishes
`SHA256SUMS.txt.sig`, its detached Ed25519 signature must verify against the
public key pinned in the app (`src/host/update-signature.ts`) before the
installer downloads, and a signature that does not verify — or that a build
with no pinned key yet cannot check — refuses the update. Without a signature
asset the check is same-origin hash only, and the update card labels it
未签名校验和 ("unsigned checksums") rather than implying more. The
installer is unsigned, so installing takes the person's explicit confirmation
(including any SmartScreen prompt) and is never silent; the update channels are
local-API only and absent from the remote gateway capability table.

## Startup integrity

A desktop app that exits silently is a security problem as much as a usability one:
the user cannot tell a crash from a block. `src/shell/startup-log.ts` makes every
startup step observable (`startup.log`, with launch tracing since 0.8.1), and an
unwritable data directory is reported and worked around instead of crashing
Chromium's singleton lock. The packaged exe also ships with the Electron
`RunAsNode` / `NODE_OPTIONS` / CLI-inspect fuses off (0.7.10), verified in the
built executable by `scripts/verify-fuses.mjs` (0.8.1), so an inherited
`ELECTRON_RUN_AS_NODE=1` cannot silently turn a double-click into a Node exit.
Honest status: on the maintainer's machine double-click launch is still not
reliable; the compatibility launcher works — see `docs/TROUBLESHOOTING.md`.

## Plugins and MCP servers

External processes are the widest trust boundary in the app, and the interface
says so where they are installed: a plugin or MCP server runs as the user,
unsandboxed by default, with the user's files and network. The controls around
that fact, each verified by the mapped tests:

- **Default-deny tool access.** An agent sees no MCP tools until the person
  grants a server or tool in the MCP pane; denied selectors win over allowed.
  A server no grant can match is never spawned just to list tools, and a newly
  installed server starts disabled.
- **Destructive calls wait for the person.** A tool declared destructive, or
  not declared read-only (the MCP annotation defaults), prompts with the exact
  arguments before running. Deny, timeout and turn cancellation refuse;
  "approve for this session" is memory-only, binds to a fingerprint of the
  exact arguments approved (different arguments prompt again, repeats are
  capped), and is dropped when the server is removed, disabled or
  reinstalled. Manual console calls (`mcp.call`) pass the same gate and need
  `{confirm:true}` over the local HTTP API; the approval queue is capped and
  every queued request is individually decidable. Builtin `shell_exec` is
  not sandboxed — an approved command runs with the person's full user
  privileges — and the prompt says so (`openWorld`) instead of implying
  workspace confinement; builtin file read/write verify the opened handle
  against the path check and refuse hard links. `web_fetch` pins each
  connection to a DNS answer it checked for private/reserved ranges
  (preserving Host/SNI) and enforces its size cap while streaming. Annotations are the server's declaration
  about itself, not a fact the client verified, so local policy outranks them:
  a write-named tool (`delete_file`, `send_email`, `files.write`) prompts even
  when it claims `readOnlyHint`, because that claim is exactly what a lying or
  compromised server would make. The only exemption is local — the person
  naming the tool in the server's `trustedReadOnlyTools` — and it waives only
  the name escalation, never a destructive or missing declaration. The name
  check is a word-boundary heuristic, not a proof: a write tool with an opaque
  name still relies on its annotations, and a read tool named `get_post`
  prompts until trusted locally.
- **Approved binaries are hash-pinned.** Install records the executable's
  SHA-256; a changed binary is refused at spawn until removed and reinstalled.
  The pin covers the executable, not script files an interpreter loads.
- **Env secrets stay in the host.** Manifest env values are sealed in the
  credential store, never returned to the renderer (names only), and a manifest
  may not set launch-altering variables such as `PATH` or `NODE_OPTIONS`.
  Inherited secret-shaped variable names are filtered from the child
  environment.
- **Every tool call attempt is audited**, refused ones included, with a SHA-256
  of the canonical argument JSON rather than the arguments themselves.
- **Optional OS sandbox per server/plugin.** When enabled, the process cannot
  read the home directory and writes only its working directory (bubblewrap on
  Linux, Seatbelt on macOS). A workdir at or above home is refused, since
  binding it back would cancel the isolation. Windows uses a bundled
  AppContainer helper; if the helper is missing the spawn is refused instead
  of pretending.
- **Stopping kills the whole process tree**, and turn cancellation propagates
  into in-flight tool sessions.
- **Remote (Streamable HTTP) servers are the same trust boundary, moved.** A
  manifest may name an `http`/`https` endpoint instead of a local command — a
  resident node on an always-on machine. The same controls apply unchanged:
  starts disabled, per-agent default-deny grants, destructive-call approval,
  audit. What changes is where the arguments go: the remote server sees every
  tool argument, and declared header values (an `Authorization` token) are
  credentials — sealed like env values, never returned to the renderer, and
  refused in the URL itself. There is no local process, so the OS sandbox and
  the binary hash pin do not apply and the interface says so. The HTTP client
  follows redirects itself (at most five hops) rather than letting fetch do
  it: every hop must stay http/https, carry no URL credentials, and never
  downgrade https to http, and crossing to another origin strips the declared
  credential headers and the session id, which belong to the configured
  endpoint only. Response bodies (JSON and SSE alike) are read incrementally
  under a byte ceiling and cut off the moment they cross it, and concurrent
  HTTP sessions are bounded globally and per server, with excess callers
  queued briefly and then refused as `busy`. Connect only
  networks you trust (a LAN, Tailscale); never expose an unauthenticated MCP
  endpoint to the public internet, and prefer `https` off the local network.

## Known gaps

| Gap | Why it stands |
|---|---|
| Credentials at rest are optimistic | The desktop shell seals keys with Electron `safeStorage` (DPAPI / Keychain) and headless `serve.ts` with an AES-256-GCM key file. By default that file sits beside the database, which stops another reader of `credentials.json` and casual copies, not code already running as the same user. `LOOMA_CREDENTIAL_KEY` or `--credential-key <path>` moves it out of the data directory, and `LOOMA_CREDENTIAL_KEY_PREVIOUS` lets a new key open and re-seal existing entries on startup; a real keystore for the headless case is still open |
| A keystore that appears mid-session is not used retroactively | When `safeStorage` reports unavailable (a Linux session with no keyring), the codec refuses to seal instead of writing an unopenable blob: the key stays in memory, the credential card says "this session only", and previously sealed entries are left untouched. That is the honest failure mode, but a user who later gets a keyring has to re-enter the key — nothing re-seals it automatically |
| Credential lifetime follows the provider | Removing the last provider that references a key now deletes that key from the persistent store (`AppHost.releaseCredentialIfUnused`, tested). A key is still only collected when its provider goes away; there is no separate expiry schedule, and headless rotation is an operator action (`LOOMA_CREDENTIAL_KEY_PREVIOUS` re-seals on startup) rather than periodic |
| No TLS certificate pinning on the *local* API | It is loopback with a bearer token; pinning adds nothing there |
| Browser phone identity is session-only | The WebCrypto key and session live in memory, so refreshing the tab requires re-pairing. Persisting a signing key in IndexedDB is possible but adds an XSS-lifetime decision; memory-only stays the safer default until that is designed explicitly |
| Rate limit is per address, not per account | There are no accounts; a device is the identity. Peers behind one proxy or NAT share a bucket, which fails in the safe direction |
| The optional agent runtime is not supervised or shipped | `src/shell/lifecycle.ts` is a pure state machine, not a process supervisor. `BUNDLED_RUNTIME` deliberately rejects its placeholder version/checksum. A real artifact, build-time checksum, and start/readiness/stop probes are required before claiming runtime readiness |
| No final packaged-window, installer, portable or physical-phone verification for the repair tree | The existing artifacts predate the source repairs. Smoke mode exits before creating a BrowserWindow and does not start or probe an agent process |
| Audit archive is not signed | Live rows rotate on a 5 000-row cap and a 90-day age limit into bounded JSONL files beside the database (`audit-archive.jsonl`, 1 MiB × 5). The archive is unkeyed and local: someone with disk access can edit or delete it, and a failed archive write is only recorded in host errors. A hash-chained or externally shipped sink is still open |
| Updater install spawn is by path | The installer is hashed through an open handle held across the spawn, but Node's stdlib cannot set a Windows deny-write share mode or spawn from a handle, so a same-user process racing the final spawn could still swap the path. Closing that window needs a native helper; the app-data ACL still excludes other users and sandboxed children |
| A remote plain-http provider is refused by design | Only loopback endpoints may use `http://`; a LAN or internet provider must present TLS. That is deliberate, not a missing feature |

## Verifying

```sh
node scripts/smoke-security-live.mjs   # token, rate limit and budget over the wire
node scripts/doc-lint.mjs              # claims, cited paths and links still match the tree
pnpm test                              # behaviour tests, including the above
```

Security claims in this document are mapped to implementation files and test titles in
`docs/security-claims.json`. `scripts/doc-lint.mjs`, also run by `pnpm run quality:all`,
fails when a mapped section, source file, test file, test title, relative link or
repository path named here drifts from the tree.
