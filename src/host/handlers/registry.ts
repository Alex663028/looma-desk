// Channel handlers, grouped by domain.
//
// `AppHost.handle()` used to be one switch with 47 cases and roughly 370 lines. Every
// new feature added another arm, and the arms were the only place the request shapes
// were described — so a change in one domain meant editing a function that also held
// six others. Splitting by domain makes each group stand alone.
//
// A handler receives the host and the payload, and returns the response value.
// It deliberately does NOT persist: `dispatch()` owns the decision about whether a
// channel mutates and therefore needs a save, so a handler cannot forget or
// double-apply it.
//
// The contract types are load-bearing here, not decoration: `HandlerTable` is a
// mapped type over `IpcRequestMap`/`IpcResponseMap`, so a handler whose payload
// or return shape drifts from `src/contracts/ipc.ts` fails typecheck at the
// table definition. The payload type is the *declared* shape — what a correct
// caller sends. What actually arrived over the wire is still untrusted:
// `validateChannelPayload` runs before the handler, and handlers re-check
// individual fields through `./fields.ts` before acting on them.
import type { IpcChannel, IpcRequestMap, IpcResponseMap } from '../../contracts/ipc.ts';
import type { AppHost } from '../app-host.ts';

/**
 * One handler for channel `K`. Throwing is the normal way to reject a request.
 *
 * The host is typed as `AppHost` directly: the import is type-only, so it is
 * erased at runtime and creates no cycle with app-host.ts (which imports the
 * merged table). That removes the per-handler `host as AppHost` cast every
 * domain module used to repeat.
 */
export type ChannelHandler<K extends IpcChannel = IpcChannel> = (
  host: AppHost,
  payload: IpcRequestMap[K],
) => IpcResponseMap[K] | Promise<IpcResponseMap[K]>;

/**
 * A domain table: any subset of channels, each handler checked against the
 * contract maps for its own channel. A key that is not a channel, or a
 * handler returning the wrong shape, is a compile error.
 */
export type HandlerTable = { [K in IpcChannel]?: ChannelHandler<K> };

/**
 * The erased form stored after merging. Per-channel typing cannot survive a
 * heterogeneous Map, so the merge is the one place the specific handler type
 * is widened; `AppHost.handle()` re-narrows by channel and validates the
 * payload at runtime before calling.
 */
export type AnyChannelHandler = (host: AppHost, payload: unknown) => unknown;

/** Merges domain tables, refusing a duplicate so a copy-paste cannot shadow a channel. */
export function mergeHandlers(...tables: HandlerTable[]): Map<string, AnyChannelHandler> {
  const merged = new Map<string, AnyChannelHandler>();
  for (const table of tables) {
    for (const [channel, handler] of Object.entries(table)) {
      if (!handler) continue;
      if (merged.has(channel)) throw new Error(`duplicate handler for channel: ${channel}`);
      merged.set(channel, handler as AnyChannelHandler);
    }
  }
  return merged;
}

/** Builds the strict channel union a table must cover, for compile-time completeness. */
export type HandledChannels<K extends IpcChannel> = { [C in K]: ChannelHandler<C> };

/** A channel that a domain module has not claimed, used to assert coverage in tests. */
export function unhandledChannels(
  all: readonly IpcChannel[],
  handlers: Map<string, AnyChannelHandler>,
): IpcChannel[] {
  return all.filter((channel) => !handlers.has(channel));
}
