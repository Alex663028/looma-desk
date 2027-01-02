// Dedupe for store-driven toasts: notify once per occurrence of a message.
//
// The previous logic only remembered the last non-null message, so a failure
// that cleared on the next successful refresh and then recurred was treated as
// already shown and silently produced no toast. Clearing the marker when the
// store value goes back to null/empty makes every recurrence visible again,
// while a message that stays present across repeated renders still notifies once.

/**
 * Given the previously notified message and the current store value, returns the
 * marker to remember plus whether a toast should fire for this transition.
 */
export function toastTransition(
  previous: string | null,
  current: string | null,
): { previous: string | null; notify: boolean } {
  const next = current && current.length > 0 ? current : null;
  if (next === null) return { previous: null, notify: false };
  if (next === previous) return { previous, notify: false };
  return { previous: next, notify: true };
}
