import type { AppState } from '../app-state.ts';
import { errorMessage, type ActionResult } from '../../view-model/action-feedback.ts';

/** Anything that can write a state patch; slices never reach past this. */
export interface PatchSink {
  set(patch: Partial<AppState>): void;
}

/** Records a failed action and resolves, so `void store.*` cannot reject unobserved. */
export function actionFailure(store: PatchSink, error: unknown): ActionResult {
  const message = errorMessage(error);
  store.set({ error: message });
  return { ok: false, detail: message };
}

/** Records a remote-gateway failure on its own field instead of the page banner. */
export function remoteFailure(store: PatchSink, error: unknown): ActionResult {
  const message = errorMessage(error);
  store.set({ remoteError: message });
  return { ok: false, detail: message };
}
