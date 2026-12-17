// Toast queue. Harnesses need transient feedback that does not steal focus and
// does not pile up: identical messages collapse, and the queue is bounded.

export type ToastTone = 'info' | 'success' | 'warning' | 'error';

export interface Toast {
  id: string;
  tone: ToastTone;
  message: string;
  createdAt: number;
  /** 0 means it stays until dismissed */
  ttlMs: number;
  /** how many identical messages collapsed into this one */
  repeats: number;
}

export const MAX_TOASTS = 4;

const DEFAULT_TTL: Record<ToastTone, number> = {
  info: 4000,
  success: 4000,
  warning: 7000,
  // An error stays long enough to be read and acted on.
  error: 9000,
};

export function makeToast(
  id: string,
  tone: ToastTone,
  message: string,
  now: number,
  ttlMs?: number,
): Toast {
  const clean = message.trim();
  if (clean.length === 0) throw new Error('a toast needs a message');
  return {
    id,
    tone,
    message: clean,
    createdAt: now,
    ttlMs: ttlMs ?? DEFAULT_TTL[tone],
    repeats: 1,
  };
}

/** Newest first, duplicates collapsed, length bounded. */
export function pushToast(queue: Toast[], toast: Toast): Toast[] {
  const existing = queue.find((t) => t.message === toast.message && t.tone === toast.tone);
  if (existing) {
    const updated: Toast = {
      ...existing,
      createdAt: toast.createdAt,
      repeats: existing.repeats + 1,
    };
    return [updated, ...queue.filter((t) => t.id !== existing.id)].slice(0, MAX_TOASTS);
  }
  return [toast, ...queue].slice(0, MAX_TOASTS);
}

export function dismissToast(queue: Toast[], id: string): Toast[] {
  return queue.filter((t) => t.id !== id);
}

/** Drops expired toasts. A toast with ttlMs 0 never expires on its own. */
export function expireToasts(queue: Toast[], now: number): Toast[] {
  return queue.filter((t) => t.ttlMs <= 0 || now - t.createdAt < t.ttlMs);
}

export interface ToastRow {
  id: string;
  tone: ToastTone;
  message: string;
  label: string;
  dismissedBy: 'time' | 'user';
}

/** Screen-reader text: repeats are announced, not lost. */
export function describeToast(toast: Toast): string {
  const prefix =
    toast.tone === 'error' ? 'Error'
      : toast.tone === 'warning' ? 'Warning'
        : toast.tone === 'success' ? 'Done'
          : 'Notice';
  const repeat = toast.repeats > 1 ? ` (${toast.repeats} times)` : '';
  return `${prefix}: ${toast.message}${repeat}`;
}

export function toRows(queue: Toast[]): ToastRow[] {
  return queue.map((t) => ({
    id: t.id,
    tone: t.tone,
    message: t.message,
    label: describeToast(t),
    dismissedBy: 'time',
  }));
}
