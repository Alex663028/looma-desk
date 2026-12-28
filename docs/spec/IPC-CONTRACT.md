# IPC contract — version 1

The desktop renderer, the local web UI and the paired-device gateway all speak the
same typed IPC surface. `src/contracts/ipc.ts` is the source of truth: channel
names in `IPC_CHANNELS`, per-channel payloads in `IpcRequestMap` and
`IpcResponseMap`, and a metadata entry for every channel in `CHANNEL_REGISTRY`.

## 1. Versioning

`IPC_CONTRACT_VERSION` is the version of the whole surface. It is bumped when an
existing channel's request or response breaks compatibility, or when a channel is
removed. Adding a channel or an optional response field does not require a bump.

`appInfo` carries `contractVersion` so a client can compare what the running host
speaks with the version it was built against. A mismatch is a warning for
diagnostics, not an automatic refusal: unknown channels still fail closed with
`400`/`404` and the error code from `src/host/error-format.ts`.

## 2. Registry entries

Each `ChannelDescriptor` records:

| Field | Meaning |
|---|---|
| `channel` | wire string, equal to the value in `IPC_CHANNELS` |
| `introducedIn` | first contract version that answered this channel |
| `deprecatedSince` | version callers should stop using it, or `null` while active |
| `replacedBy` | replacement channel, or `null` |
| `removedIn` | version the channel stops answering, or `null` |
| `note` | short migration hint, or `null` |

`channelDescriptor(channel)` returns the entry for a wire string and `null` for
anything outside the contract, including prototype keys such as `toString`.

## 3. Adding, deprecating, removing

- **Add** a channel: add it to `IPC_CHANNELS` and to `IpcRequestMap`/`IpcResponseMap`,
  give it a handler, and, when the local web API or paired gateway should expose it,
  update `LOCAL_API_CHANNELS` or `CHANNEL_CAPABILITY`. `CHANNEL_REGISTRY` picks it up
  automatically. The channel becomes active at the current contract version.
- **Deprecate** a channel: add an entry to `CHANNEL_DEPRECATIONS` with
  `deprecatedSince` (no later than the current version), `replacedBy` when a
  replacement exists, and a `removedIn` later than `deprecatedSince`. Keep the
  handler working until `removedIn`.
- **Remove** a channel at `removedIn`: delete its handler, its entries in the
  request/response maps, its `LOCAL_API_CHANNELS`/`CHANNEL_CAPABILITY` mention, its
  `CHANNEL_DEPRECATIONS` entry, and its channel constant; bump
  `IPC_CONTRACT_VERSION`.

`createChannelRegistry` validates these rules at import time and throws on an
unknown channel, a future `deprecatedSince`, a `removedIn` that is not later than
`deprecatedSince`, or a replacement that is not registered.

## 4. How the contract is enforced

The maps are load-bearing types, not documentation. `HandlerTable` in
`src/host/handlers/registry.ts` is a mapped type over
`IpcRequestMap`/`IpcResponseMap`, so a handler whose payload or return shape
drifts from this contract fails typecheck where the table is defined, and
`AppHost.dispatch<K>` takes `IpcRequestMap[K]` and returns
`IpcResponseMap[K]`. A channel missing from either map, or a handler keyed by
a non-channel, is a compile error.

That covers callers the typechecker can see. Bytes off the wire are still
untrusted: the HTTP surfaces cast once at their edge, then
`validateChannelPayload` checks the envelope and each handler re-checks its
fields (`src/host/handlers/fields.ts`) before acting, answering `400` with
the field name. Tests that deliberately send malformed payloads write them
`as never` so the intent is explicit at the call site.

## 5. Tests

`tests/ipc-contract.test.ts` enforces the invariants: one descriptor per channel,
no duplicate channel strings, frozen registry/descriptors, validation errors for
malformed deprecation windows, and an `appInfo` response that reports
`IPC_CONTRACT_VERSION`. The local-surface split between `LOCAL_API_CHANNELS` and
its exclusion list is covered by `tests/local-api-surface.test.ts`.
