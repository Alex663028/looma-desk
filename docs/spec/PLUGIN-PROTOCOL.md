# Adapter plugin protocol — version 1

A plugin is an executable that answers a turn for one agent. The host runs it as a
child process, writes one request line, reads its answer lines, and kills it. The
boundary is a pipe, not a shared library: a plugin that loops, crashes or leaks a
handle belongs to a process the host can always stop, and an upgrade to the host cannot
change how the plugin runs.

This document is the contract. Everything below is enforced somewhere in
`src/core/plugins/`, and the failure text a person sees is quoted where it matters.

- `manifest.ts` — parses and refuses a manifest (`parsePluginManifest`, `ManifestError`)
- `plugin-adapter.ts` — runs one turn (`PluginAgentAdapter`, `PluginError`)
- `plugin-registry.ts` — install, enable, bind, remove, restore

## 1. The manifest

A JSON object. `id`, `name`, `version`, `api`, `command` and `capabilities` are
required; the rest have defaults.

| Field | Type | Required | Limits |
|---|---|---|---|
| `api` | integer | yes | must equal `1`; a different number is refused, never coerced |
| `id` | string | yes | ≤64 chars, `^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$` |
| `name` | string | yes | ≤80 chars, non-blank |
| `version` | string | yes | ≤32 chars, `1.2.3` with an optional `-prerelease`/`+build` suffix |
| `command` | string | yes | absolute path that exists; a bare name is refused |
| `args` | string[] | no | ≤32 entries, each ≤1024 chars, no C0 control characters |
| `workdir` | string | no | absolute path naming an existing directory; defaults to the OS temp dir |
| `capabilities` | string[] | yes | closed set, must include `chat` |
| `timeoutMs` | integer | no | 1 000–120 000, default 60 000 |
| `maxOutputBytes` | integer | no | 4 096–8 388 608, default 1 048 576 |

Refusals are collected, not short-circuited: a bad manifest is rejected once with every
problem joined by `; `. Fixing a hand-written document one refusal at a time is how a
document gets abandoned half-way.

`command` must be absolute because a bare name is resolved against whatever `PATH`
holds at launch — the same manifest would run a different program tomorrow. The path is
checked at install time and again when a stored record is restored; a plugin whose
executable has since disappeared is dropped with its bindings rather than failing at the
next turn.

The `id` is also accepted under the name `pluginId`, so a record read back from the
database runs through exactly the same rules as a fresh paste.

## 2. One turn

The host spawns `command` with `args`, `cwd` set to `workdir` (or the OS temp dir),
`shell: false`, and pipes on all three standard streams.

It then writes exactly one JSON object as one line, and half-closes stdin so a plugin
may read to end of input:

```json
{"api":1,"kind":"invoke","agentId":"a1","prompt":"...","context":"...","skills":[],"memories":[],"remainingTokens":null,"sessionRef":null,"taskId":null,"promptInContext":false}
```

| Field | Meaning |
|---|---|
| `api` | protocol version, always `1` |
| `agentId` | the agent this turn speaks as |
| `prompt` | the message to answer |
| `context` | the transcript the host chose to send, already rendered as text |
| `skills` / `memories` | the entries the host selected for this turn |
| `remainingTokens` | the budget left in this conversation, or `null` when unbounded |
| `sessionRef` | the handle this plugin returned earlier, or `null` on a first turn |
| `taskId` | set when this turn is a task dispatch the host will verify |
| `promptInContext` | `true` when `prompt` already appears inside `context` |

`promptInContext` exists because the two cases are genuinely different: a plugin that
appends `prompt` to a context it assumed did not contain it asks the same question
twice, and pays for it.

## 3. The answer

The plugin writes zero or more lines to stdout. Each line is one JSON object with a
`kind`:

| `kind` | Payload | Rules |
|---|---|---|
| `delta` | `{"text": "..."}` | zero or more, presentation only |
| `reply` | `{"body": "...", ...}` | exactly one; `body` must be non-blank |
| `error` | `{"message": "..."}` | ends the turn as a plugin failure |

A `reply` may also carry:

| Field | Effect |
|---|---|
| `usage` | `{"tokensIn": n, "tokensOut": n, "cost": x}` — see §6 |
| `sessionRef` | a handle the host stores and sends back next turn; requires the `session:resume` capability |
| `statusComment` | one line shown as this agent's status, trimmed and cut to 200 chars |
| `blocked` | `true` when the plugin cannot continue without a person |

Anything else is a protocol violation and fails the turn rather than being ignored: a
plugin written against a newer version must be told so instead of half-working. An
unknown `kind`, a line that is not JSON, a JSON value that is not an object, a `delta`
without a string `text`, a `reply` with an empty `body`, or a `sessionRef` without the
matching capability each produce a specific sentence.

A plugin that returns a `sessionRef` without declaring `session:resume` is refused with
`the plugin returned a sessionRef without declaring the "session:resume" capability` —
a handle the host will never send back is a manifest that understates what the plugin
does.

## 4. Limits and failure codes

| Code | Raised when |
|---|---|
| `timeout` | no settlement within `timeoutMs` |
| `bad-response` | not JSON, wrong shape, unknown kind, empty body, over `maxOutputBytes`, one line over 64 KiB, or the process exited without answering |
| `plugin` | the plugin sent `{"kind":"error"}`; the message is cut to 300 chars |
| `configuration` | the process could not start, had no stdio pipes, or broke a manifest rule it had not declared |
| `cancelled` | the person pressed stop, or the plugin was disabled or removed mid-turn |

The total output cap is `maxOutputBytes`; the per-line cap is 64 KiB. Stderr is kept only
to explain an exit: the last non-empty line, at most 200 chars, is appended to the
failure text. 8 KiB of stderr is retained, and no more — a longer diagnosis is not one.

The process ends with `SIGKILL`. On Windows that maps to `TerminateProcess`, which is
the only signal that stops a child ignoring the polite one.

## 5. Environment

The child does not inherit the launching environment wholesale. Variables whose names
look like credentials are dropped before the spawn:

```
/(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|SESSION_ID)/i
```

and `LOOMA_PLUGIN_PROTOCOL=1` is added.

This is a default, not a guarantee, and it is worth being plain about it: **a child
process can read any file its user can.** The filter exists so that an API key exported
into the shell that launched the app is not silently handed to third-party code. It
does not sandbox anything, and it is not a substitute for reading what you install.

## 6. Usage and cost

A `usage` block is taken as reported, provided `tokensIn` and `tokensOut` are finite
non-negative numbers. A missing `cost` is recorded as `0` with `costEstimated: true`;
so is a whole `usage` block that was never sent, in which case tokens are estimated from
the request and the body.

A plugin has no price list in this application, so an absent cost is not filled with
invented money. `costEstimated` is the field that says which numbers were measured.

## 7. Capabilities

| Capability | Meaning |
|---|---|
| `chat` | required; the plugin answers turns |
| `streaming:delta` | the host will surface `delta` lines as they arrive |
| `session:resume` | the plugin may return `sessionRef` and will receive it back |

The host asks before it acts: a plugin without `session:resume` is sent the full context
every turn, and the conversation engine does not send a stored handle to an adapter that
never declared it. An undeclared capability is not an optimisation the host assumes; it
is a claim the host requires.

## 8. Lifecycle and authority

Installing stores the parsed record. Enabling makes it eligible to answer. Binding
points one agent at one plugin — a route, not an agent property, so the agent keeps its
model binding and falls back to it the moment the plugin is off. One plugin may serve
several agents.

- **Disable is a revocation, not a pause.** In-flight turns are ended as `cancelled`,
  the child processes are killed, the cached adapter is dropped, and bound agents stop
  routing to it immediately.
- **Removing unbinds.** The reply reports how many agents were unbound so the
  consequence is visible instead of silent.
- **Restore revalidates.** Stored records run through today's manifest rules at startup.
  A row that would be refused now — an expired protocol version, a missing executable —
  is dropped along with its bindings, so an upgrade cannot keep alive a contract it no
  longer offers.

A plugin supplies text. It does not decide that a task is finished: when `taskId` is
set, the task board decides completion from the dispatch the host issued, and a reply
that does not match the active dispatch is refused there, not here.

## 9. What this is not

- **Not a sandbox.** No seccomp, no container, no filesystem jail. It is a process the
  host can kill, and a filtered environment.
- **Not signed.** There is no trust store, no publisher check, no checksum. The record
  shows `command` and `args` in the interface precisely because the person installing it
  is the one who has to recognise them.
- **No marketplace, no auto-update.** A plugin is updated by replacing the executable;
  the record is revalidated on the next start.
- **No version ranges.** `api` is an exact match. A newer plugin is refused with both
  numbers named rather than tried hopefully.

## 10. A minimal plugin

```js
import { createInterface } from 'node:readline';

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const request = JSON.parse(line);
  process.stdout.write(JSON.stringify({ kind: 'delta', text: 'thinking' }) + '\n');
  process.stdout.write(JSON.stringify({
    kind: 'reply',
    body: `you said: ${request.prompt.slice(0, 200)}`,
    usage: { tokensIn: 12, tokensOut: 8 },
    statusComment: 'echoed the turn',
  }) + '\n');
});
```

with this manifest beside it:

```json
{
  "api": 1,
  "id": "example.echo",
  "name": "Echo",
  "version": "1.0.0",
  "command": "/absolute/path/to/node",
  "args": ["/absolute/path/to/echo.mjs"],
  "capabilities": ["chat", "streaming:delta"]
}
```

The fixture that the test suite actually drives is `tests/fixtures/plugin-echo.mjs`; it
takes a mode argument so the same file can echo, stream, resume, sleep, flood, exit
non-zero, send an unknown kind, report its filtered environment, or exit without
answering.

## 11. Checking a plugin by hand

A plugin is a line-in, line-out program, so it can be tested without this application:

```sh
printf '%s\n' '{"api":1,"kind":"invoke","agentId":"a1","prompt":"hello","context":"","skills":[],"memories":[],"remainingTokens":null,"sessionRef":null,"taskId":null,"promptInContext":false}' \
  | /absolute/path/to/node /absolute/path/to/echo.mjs
```

A reply, no stderr output and exit status 0 is the whole contract. If the second line is
a stack trace, the manifest is not the problem.

## 12. Host surfaces

The plugin channels are part of the typed IPC contract (`src/contracts/ipc.ts`):

| Channel | Payload → reply |
|---|---|
| `looma:plugin.list` | — → `{plugins, bindings}` |
| `looma:plugin.install` | `{document}` → `PluginRecord` |
| `looma:plugin.enable` | `{pluginId, enabled}` → `PluginRecord` |
| `looma:plugin.remove` | `{pluginId}` → `{removed, unbound}` |
| `looma:plugin.bind` | `{agentId, pluginId \| null}` → `{agentId, pluginId}` |

Installing, enabling, removing and binding are mutating operations and are treated as
such by the host's permission gate; listing is not.
