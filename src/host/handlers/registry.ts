// Channel handlers, grouped by domain.
//
// `AppHost.handle()` used to be one switch with 47 cases and roughly 370 lines. Every
// new feature added another arm, and the arms were the only place the request shapes
// were described — so a change in one domain meant editing a function that also held
// six others. Splitting by domain makes each group stand alone.
//
// A handler receives the host and the raw payload, and returns the response value.
// It deliberately does NOT persist: `dispatch()` owns the decision about whether a
// channel mutates and therefore needs a save, so a handler cannot forget or
// double-apply it.
import type { IpcChannel } from '../../contracts/ipc.ts';

/** One handler per channel. Throwing is the normal way to reject a request. */
export type ChannelHandler = (host: unknown, payload: unknown) => unknown;

/**
 * A registry keyed by channel.
 *
 * `unknown` for the host argument keeps this module free of an import cycle with
 * app-host.ts; each domain module narrows it to `AppHost` through a local cast, which
 * the typechecker verifies because the methods it calls must exist.
 */
export type HandlerTable = Record<string, ChannelHandler>;

/** Merges domain tables, refusing a duplicate so a copy-paste cannot shadow a channel. */
export function mergeHandlers(...tables: HandlerTable[]): Map<string, ChannelHandler> {
  const merged = new Map<string, ChannelHandler>();
  for (const table of tables) {
    for (const [channel, handler] of Object.entries(table)) {
      if (merged.has(channel)) throw new Error(`duplicate handler for channel: ${channel}`);
      merged.set(channel, handler);
    }
  }
  return merged;
}

/** Builds the strict channel union a table must cover, for compile-time completeness. */
export type HandledChannels<K extends string> = Record<K, ChannelHandler>;

/** A channel that a domain module has not claimed, used to assert coverage in tests. */
export function unhandledChannels(
  all: readonly IpcChannel[],
  handlers: Map<string, ChannelHandler>,
): IpcChannel[] {
  return all.filter((channel) => !handlers.has(channel));
}
