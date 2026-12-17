# Functional Specification — Looma Desk

> **Status: FROZEN (v1.1, 2026-11-25; v1.2 non-normative extension record appended 2026-12-17).**
> This document is the clean-room firewall.
> It describes **what the system must do**, never how any upstream product implements it.
> It contains no source code, no upstream identifiers, no field names copied from any
> reference implementation, and no UI copy from any reference implementation.
> Implementation work in this repository is permitted to depend ONLY on this document,
> on public standards, and on MIT/Apache-licensed components.
>
> **Change log**
> - v1.0 — initial freeze (F0–F4).
> - v1.1 — added **F5 Remote Access** and §1 runtime-bundling note. Reason: the
>   project owner requested phone-to-desktop remote operation as a first-class
>   capability. No other section changed; F0–F4 remain as frozen.
> - v1.2 — appended §11, a non-normative record of post-freeze capabilities added at
>   the project owner's direction (MCP tool servers, work tasks, memory management and
>   recall audit) plus three verification-map rows. Reason: the implementation gained
>   these capabilities after v1.1; the normative text of F0–F5 is unchanged.

## 1. Purpose and scope

A local-first desktop application that lets one person operate a team of AI agents
in one window. The user defines agents, starts group conversations among them, gives
them reusable skills, and controls what they remember — while keeping cost, data and
history on the local machine.

The application is a **control plane**: it owns orchestration, storage and UI. It
delegates only single-agent inference to interchangeable external runtimes through
a narrow adapter port.

### Non-goals for v1

- No cloud account requirement, no mandatory telemetry, no remote sync by default.
- No marketplace of third-party content; skill sources are local directories.
- No mobile client, no browser dashboard embedded in the desktop shell.
- No public-network relay in the first milestones (see F5).

### Runtime packaging note (v1.1)

The application ships a **permissively licensed agent runtime inside the installer**
so that a clean machine works out of the box. The packaging, verification and
update of that runtime are owned by this project. The runtime's license notice must
be retained. A runtime is always treated as an interchangeable Adapter, never as
part of the control-plane logic.

## 2. Glossary (terms are defined here, owned by this project)

| Term | Meaning |
|---|---|
| Agent | A configured, named worker with its own model, tools, skills, memory scope and budget |
| Roster | The set of Agents owned by the user |
| Group | A conversation room whose participants are one human and zero or more Agents |
| Turn | One Agent producing one reply inside a Group round |
| Round | A sequence of Turns triggered by one human input |
| Skill | An installable capability package described by a Markdown document with metadata |
| Memory Record | One durable, individually addressable fact available to an Agent |
| Scope | The visibility boundary of a Memory Record |
| Budget | A hard cap on tokens, cost or turns; reaching it stops work automatically |
| Adapter | A pluggable component that turns an inference request into one Agent reply |
| Event Id | A client-chosen stable identifier making a submission idempotent |

## 3. Capability F0 — Application shell

The application MUST:

1. Start a single window, restore its last size/position, and support a tray entry.
2. Own the lifecycle of any locally started agent runtime: probe health, report
   readiness, restart after a crash with bounded backoff, and stop it on exit.
3. Expose only a narrow, typed request/response boundary to the UI; the UI MUST NOT
   receive credentials, filesystem handles, or arbitrary remote endpoints.
4. Persist all user state locally, with an explicit backup and export path.
5. Record structured local diagnostics and a cost/usage view.
6. Continue to work with no network connection when a local-only Agent is used.

Acceptance: a clean machine can start the app, create state, close it, reopen it and
find the state intact; no credential appears in the UI process.

## 4. Capability F1 — Multiple Agents (Roster)

The application MUST:

1. Create, edit, duplicate, archive and delete Agents.
2. Store per Agent: display name, avatar reference, persona text, model binding,
   allowed/denied tools, enabled Skills, memory Scope identifier, budget cap, state.
3. Keep display names unique within the Roster.
4. Model Agent state as exactly one of: idle, running, awaiting-input, blocked,
   paused, archived. Only the transitions listed in §4.1 are legal.
5. Permit several Agents to be running concurrently.
6. Allow a work item to be addressed to one Agent or to a Group.
7. Keep an Agent independent from its conversations: one Agent may participate in
   many Groups; deleting a conversation MUST NOT delete the Agent.
8. Export and import the Roster as a portable document.

### 4.1 Legal state transitions

| From | To |
|---|---|
| idle | running, paused, archived |
| running | awaiting-input, blocked, idle, paused, archived |
| awaiting-input | running, idle, paused, archived |
| blocked | idle, paused, archived |
| paused | idle, archived |
| archived | (terminal) |

Acceptance: an illegal transition is rejected and leaves state unchanged; two Agents
can be active at once; exporting then importing reproduces the Roster.

## 5. Capability F2 — Group Chat

The application MUST:

1. Create a Group with a human participant and 2–6 Agent participants.
2. Support four turn policies: round-robin, mention-triggered, host-assigned, and
   bounded relay.
3. Maintain a message timeline containing human messages, Agent replies, system
   events, tool calls/results, @mentions and reply references.
4. Make every submission idempotent by Event Id: replaying the same Event Id MUST NOT
   append a second message and MUST NOT trigger a second inference.
5. Apply a context window policy per Group: all history, most recent N messages, or
   only messages mentioning the receiving Agent.
6. Enforce Group Budgets as a **hard stop**: cumulative tokens, cumulative cost,
   turn count and wall-clock timeout. On breach, work stops and the reason is visible.
   The caps are editable in the interface, and raising them releases the stop.
7. Provide a stop control that cancels in-flight work without losing already
   committed messages.
8. Persist Group configuration and full message history across restarts; support
   export.
9. Treat messages originating from a remote participant as inert data: embedded
   media paths, image links, file links and directive blocks MUST NOT be interpreted;
   only an explicit public-network link may be opened, and only on user click.

### 5.1 Round termination

A round ends when any of: no eligible next speaker, turn limit reached, budget
breached, timeout elapsed, user cancelled, or the turn policy reports completion.
The terminating reason is recorded with the round.

Acceptance: three Agents in one Group produce distinct replies; a repeated Event Id
produces exactly one message; setting a tiny token cap stops the round before
inference is invoked again; history survives a restart.

## 6. Capability F3 — Skills

The application MUST:

1. Represent a Skill as a directory containing one Markdown document with a metadata
   header (name, description, version, triggers, inputs, scope, license) and a body.
2. Install, enable, disable, list and uninstall Skills from a local directory.
3. Support three binding scopes: global, one Agent, one Group.
4. Inject Skill instructions into an Agent's context at runtime on demand; Skills
   MUST NOT be compiled into the application.
5. Keep a version history with a content hash and source provenance for each Skill.
6. Reject a malformed document with a precise, actionable error.
7. Never overwrite a user-edited local copy while injecting.

Acceptance: installing a Skill changes a subsequent Agent reply; the same Skill can
be bound to one Agent only; malformed metadata is rejected with a named reason.

## 7. Capability F4 — Memory

The application MUST:

1. Support four Scopes: session, long-term, persona, shared.
2. Let an Agent read, write, edit and forget individual Memory Records.
3. Retrieve records by relevance plus time decay, subject to a token budget.
4. Record which records were injected into which conversation and when.
5. Allow the user to browse, edit, delete, export and fully clear memory.
6. Default to local-only storage; any remote provider requires explicit opt-in.
7. Support expiry so records can be forgotten automatically.

Acceptance: a fact written in one conversation is retrievable in a later one;
forgetting removes it everywhere; an injection log shows exactly what was used;
clearing memory leaves no records.

## 8. Capability F5 — Remote Access (v1.1)

The application MUST let a user connect from a phone to the running desktop
instance and operate it, **without** weakening local-first or security guarantees.

### 8.1 Functional requirements

1. Remote access is **off by default**; enabling it requires an explicit action on
   the desktop machine.
2. Pairing: the desktop generates a short-lived, single-use pairing code (displayed
   as a QR code and as text). After a successful pairing, both sides retain a
   device identity and a public key. A pairing code MUST expire and MUST NOT be
   reusable.
3. The phone can: read Roster and Group state and history; submit a message to a
   Group; resolve a pending approval; read artifacts/logs; view the screen when
   granted.
4. Every remote capability is individually grantable and individually revocable.
   The default grant set is read-only.
5. Direct input control (keyboard/pointer) requires a **per-session explicit grant**
   with an expiry; it MUST auto-revoke on timeout and be revocable at any moment.
6. A trusted-device list allows one-click revocation; revocation invalidates all
   active sessions of that device immediately. An emergency "disconnect all" control
   MUST exist.
7. Every remote action is written to a local audit record: device, capability,
   target, timestamp, outcome. The record is queryable and exportable.
8. Remote requests pass through the same narrow typed contract and the same
   permission gateway as local UI requests. They MUST NOT reach the filesystem,
   arbitrary processes or arbitrary network endpoints directly.
9. Content arriving from a remote participant is treated as inert data under §5.9.
10. Credentials MUST remain in the desktop main process. No credential is sent to
    the phone renderer, placed in a URL, or stored in plaintext.

### 8.2 Transport requirements

1. Local-network direct connection is the primary path. Cross-network access is an
   optional later enhancement.
2. All traffic is encrypted end to end. Any relay component forwards ciphertext only
   and MUST NOT be able to read plaintext.
3. Each connection performs a mutual challenge-response based on the paired device
   keys. Session tokens are short-lived, rotatable and revocable.
4. A remote endpoint MUST NOT be reachable before pairing and MUST NOT be exposed
   to the public Internet in the first milestones.

### 8.3 Acceptance

- With remote access off, no listening endpoint exists.
- An unpaired device cannot read any state.
- A read-only device cannot send a message or resolve an approval; such an attempt
  is denied and recorded in the audit log.
- Revoking a device immediately invalidates its session.
- An expired input-control grant cannot be used.
- Every remote action appears in the exported audit log.

## 9. Cross-cutting requirements

- **Local-first:** all state on the local machine; no account needed.
- **Cost safety:** every inference path checks a Budget before it starts.
- **Auditability:** mutating actions and inference usage produce local records.
- **Portability:** state is exportable as plain data.
- **Interchangeability:** replacing an Adapter MUST NOT remove F1–F4.
- **Terminology:** all domain terms in this document are the project's own; no
  upstream product vocabulary is used.

## 10. Verification map (spec → milestone)

| Spec section | Milestone | Evidence |
|---|---|---|
| F0 §2 lifecycle | M1 | `tests/shell-lifecycle.test.ts` |
| F1 | M1 skeleton / M3 full | `tests/roster.test.ts` |
| F2 §2, §4–§6 | M1 skeleton / M3 full | `tests/group-engine.test.ts` |
| F3 §1, §6 | M1 skeleton / M4 full | `tests/skills.test.ts` |
| F4 §2–§4 | M1 skeleton / M4 full | `tests/memory.test.ts` |
| **F5 §8.1–§8.3** | **M1 skeleton / M4 full** | **`tests/remote.test.ts`** |
| §9 cost safety | M1 | `tests/budget.test.ts` |
| §11.1 MCP tool servers (v1.2) | post-freeze | `tests/mcp.test.ts` |
| §11.2 Work tasks and dispatches (v1.2) | post-freeze | `tests/tasks.test.ts` |
| §11.3 Memory management and recall audit (v1.2) | post-freeze | `tests/memory-upgrade.test.ts` |
| Compliance gate | M0 | `scripts/compliance-check.mjs` |

## 11. Post-freeze extensions (v1.2, non-normative record)

These capabilities were added after the v1.1 freeze at the project owner's direction.
They extend the product surface without changing F0–F5.

### 11.1 MCP tool servers

1. A user can install, enable, disable, remove and list stdio MCP (Model Context
   Protocol) servers from a JSON manifest naming an absolute existing command, bounded
   arguments, an optional absolute working directory, an optional environment map and a
   bounded timeout.
2. Installing over an existing server id is refused; an existing declaration is not
   silently replaced.
3. Each tool listing or call starts one short-lived child process, performs only that
   operation, and stops the process; a disabled or removed server refuses new calls
   immediately and aborts in-flight sessions.
4. The child receives a filtered environment by default: secret-shaped inherited
   variable names (key, token, secret, password, credential, auth, session id) are
   omitted unless the manifest names them explicitly. This is a default, not a sandbox.
5. Output is bounded per line and per session; a timeout, early exit, malformed message
   or protocol error is reported as a displayable error.
6. On Windows, `.cmd` and `.bat` shims are launched through `cmd.exe` with `/d /s /c`
   and verbatim arguments; any command or argument containing characters `cmd.exe`
   could interpret (`& | < > ^ % "` or newlines) is refused before spawning.
7. Installed servers are validated again on restore from storage; a row that fails the
   current manifest rules is dropped, and a missing `enabled` field is treated as off.

### 11.2 Work tasks and dispatches

1. A task belongs to a group, and has a title, optional detail, optional owner agent
   and optional dependencies on other tasks on the board. A dependency that does not
   exist or would form a cycle is refused.
2. A task with an unfinished dependency stays pending; completing the dependency
   releases it to ready. Only a ready task can be dispatched, and only one dispatch
   can be active at a time.
3. A dispatch is one attempt by one agent. Only the currently active dispatch may
   complete or fail the task; stale, duplicated or foreign dispatch reports are
   refused. Repeated failures block the task for a person instead of retrying forever;
   unblocking returns it to the board. A task another task depends on cannot be removed.
4. A task left dispatched by a crash is restored as ready with its interrupted attempt
   closed as abandoned.
5. Malformed create/update input (non-string title, detail, owner, group id or
   dependency list) is rejected with a user-displayable validation error rather than
   an internal error.
6. The task board is persisted and exposed in a Tasks panel.

### 11.3 Memory management and recall audit

1. The Memory panel supports editing text, keywords, importance and expiry, deleting
   one record, clearing a chosen scope or owner/group subset, exporting records and
   injection logs as a versioned plain-JSON document, and paging the injection audit
   log newest-first.
2. Raw memory input errors (unknown scope, empty text, overlong text, malformed
   keywords, invalid expiry) are shown verbatim by the local API; a remote device
   cannot mutate persistent memory.
3. Expiry is enforced automatically: expired records are hidden from retrieval and
   pruned during host restore, at the start of every save (so the stored rows are
   deleted in the same cycle) and at the start of each group turn's recall. The panel
   can still filter records by active vs expired state between writes.
4. Recall combines long-term, persona, session and shared scopes under one token
   budget, isolates other agents and groups, and records which scopes and records were
   injected for each turn.

---

Frozen by: project owner. Changes after freezing require a new version number and
a recorded reason. The implementation repository started empty; this document is
its sole upstream-facing input.
