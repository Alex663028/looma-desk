import React from 'react';
import type { Toast } from '../view-model/toasts.ts';
import { describeToast, expireToasts, dismissToast } from '../view-model/toasts.ts';
import { t } from '../view-model/i18n.ts';

export function ToastStack({
  toasts,
  onChange,
}: {
  toasts: Toast[];
  onChange: (next: Toast[]) => void;
}): React.ReactElement | null {
  // Expiry is driven here so a toast cannot outlive its ttl even if nothing else
  // re-renders, and a ttl of 0 stays until dismissed.
  React.useEffect(() => {
    if (toasts.length === 0) return;
    const timer = setInterval(() => {
      const next = expireToasts(toasts, Date.now());
      if (next.length !== toasts.length) onChange(next);
    }, 500);
    return () => clearInterval(timer);
  }, [toasts, onChange]);

  if (toasts.length === 0) return null;

  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast toast--${toast.tone}`}>
          <span className="toast__text" aria-label={describeToast(toast)}>{toast.message}</span>
          {toast.repeats > 1 && <span className="toast__count mono">×{toast.repeats}</span>}
          <button
            type="button"
            className="toast__close"
            aria-label={t('toast.dismiss')}
            onClick={() => onChange(dismissToast(toasts, toast.id))}
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
