# Security policy

## Reporting a vulnerability

Open a [private security advisory](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
on this repository. Please do not open a public issue for anything that could be
exploited before a fix ships.

Useful in a report:

- what an attacker gains, not just which line looks wrong;
- the version or commit, and the platform;
- the smallest reproduction you can make — a request, a file, a sequence of clicks.

You will get an acknowledgement, and credit in the advisory unless you ask
otherwise.

## What this application holds

Looma Desk is local-first. Everything it stores lives under the user's own data
folder; there is no project server and no account.

| Data | Where it lives | Protection |
|---|---|---|
| Conversations, agents, skills, memory | `state.sqlite` in the data folder | filesystem permissions alone |
| API keys for model providers | `credentials.json` beside the database | sealed with the OS keystore (DPAPI on Windows), or AES-256-GCM under a key file in a headless run |
| Device identity (Ed25519 private key) | `tls/device-identity.json` | filesystem permissions, mode `0600` where supported |
| The local API token | memory only, delivered in a URL fragment | regenerated every launch |

The threat model, and the reasoning behind each of those choices, is in
[`docs/SECURITY.md`](docs/SECURITY.md). Notable properties:

- The local JSON API requires a per-launch bearer token and validates `Host` and
  `Origin`, so a page on the internet cannot drive it through DNS rebinding.
- The token is never written into the served document and is redacted from
  `startup.log` and the smoke report.
- Remote access is off until a person enables it; when on, it is TLS with a mutual
  Ed25519 handshake and per-request signatures.
- No network listener is opened by default.
- The packaged executable has the Electron `RunAsNode`, `NODE_OPTIONS` and
  CLI-inspect fuses flipped off (0.7.10, verified in the shipped exe since
  0.8.1), so inherited developer-shell variables cannot change how it starts.
- MCP tool annotations (`readOnlyHint` and friends) are a server's declaration
  about itself, not a verified fact. Local policy outranks them: a write-named
  tool waits for the person's approval even when it claims to be read-only,
  unless the person locally trusted that tool (`trustedReadOnlyTools`).

## Scope

In scope: the application code in `src/`, the packaging configuration, and the
build scripts in `scripts/`.

Out of scope:

- the behaviour of third-party agent CLIs that this application can install — report
  those to their publishers;
- anything that requires an attacker to already run code as the same user, except
  where the design claims otherwise (for example, the local API token is explicitly
  meant to resist a *different* local process);
- missing hardening with no demonstrated impact. A finding is much easier to act on
  when it names what an attacker gains.

## Supported versions

The project is pre-1.0. Fixes land on `main`; there are no long-lived release
branches, and only the latest release is supported.

## Signed releases

Builds are currently **unsigned**, so Windows SmartScreen warns on first run. Every
release publishes `SHA256SUMS.txt`; verify a download against it before running.
`docs/SIGNING.md` records the options for changing this.
