// A cancellation handle for one in-flight request.
//
// An agent can be mid-turn in several groups at once. Cancelling by agent id
// alone would stop every conversation that shares the agent, so the engine
// hands each turn its own token and only the owner of a token may cancel it.
import type { CancelToken } from './adapters/agent-adapter.ts';

export function createCancelToken(): CancelToken {
  const controller = new AbortController();
  let adopted = false;
  return {
    controller,
    cancel: () => controller.abort(),
    get aborted() { return controller.signal.aborted; },
    adopt: () => { adopted = true; },
    get adopted() { return adopted; },
  };
}
