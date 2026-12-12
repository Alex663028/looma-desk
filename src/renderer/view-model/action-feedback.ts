import { t } from './i18n.ts';

/**
 * Result of a renderer action whose caller may be a `void` event callback.
 *
 * A failed action resolves with `ok: false` instead of rejecting. That keeps
 * `void store.*` call sites from creating unhandled promise rejections, while
 * still letting a panel preserve its draft until it knows the write succeeded.
 */
export interface ActionResult {
  ok: boolean;
  detail: string;
}

/** Returns a failure message for an unsuccessful result; null means success/legacy void. */
export function failureDetail(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null;
  const failed = ('ok' in result && result.ok === false)
    || ('removed' in result && result.removed === false)
    || ('revoked' in result && result.revoked === false);
  if (!failed) return null;
  if ('detail' in result && typeof result.detail === 'string' && result.detail.trim().length > 0) {
    return result.detail;
  }
  if ('reason' in result && typeof result.reason === 'string' && result.reason.trim().length > 0) {
    return result.reason;
  }
  return t('common.actionFailed');
}

/** Normalises both synchronous throws and rejected promises for panel-local feedback. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs an asynchronous UI action, invoking the success callback only after it has
 * actually succeeded. Panels use this to keep drafts intact after a failed write.
 */
export async function performAction(
  action: () => unknown,
  onSuccess: () => void,
  onFailure: (message: string) => void,
): Promise<boolean> {
  try {
    const result = await action();
    const failure = failureDetail(result);
    if (failure) {
      onFailure(failure);
      return false;
    }
    onSuccess();
    return true;
  } catch (error) {
    onFailure(errorMessage(error));
    return false;
  }
}
