// The app menu: a popup that hangs under the rail's menu button and replaces the
// native File/Edit/View/Window bar. It is modal while open — a pointer press anywhere
// else closes it — and it is a keyboard menu: arrows move, Enter runs, Escape closes
// and hands the focus back to the button. Its keys are caught on the window rather
// than on the popup, so they work wherever the focus happens to be.
import React from 'react';
import type { AppMenuItem, AppMenuSection } from '../view-model/app-menu.ts';
import { t } from '../view-model/i18n.ts';

export function AppMenu({
  open,
  sections,
  anchorRef,
  onClose,
  onRun,
}: {
  open: boolean;
  sections: AppMenuSection[];
  /** the button the popup hangs under; it gets the focus back after a keyboard close */
  anchorRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onRun: (item: AppMenuItem) => void;
}): React.ReactElement | null {
  const items = React.useMemo(() => sections.flatMap((section) => section.items), [sections]);
  const [active, setActive] = React.useState(0);
  // Where the popup goes: under the button, measured when the menu opens so a
  // collapsed rail or a resized window cannot leave it in the wrong place.
  const [spot, setSpot] = React.useState<{ top: number; left: number } | null>(null);
  const listRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    if (!open) return;
    const rect = anchorRef.current?.getBoundingClientRect();
    setSpot(rect ? { top: rect.bottom, left: rect.left } : { top: 0, left: 0 });
    setActive(0);
  }, [open, anchorRef]);

  // The highlighted item is also given the focus, so a screen reader names it. The
  // keys below do not depend on that landing: a window that cannot take the focus
  // still gets a working menu.
  React.useEffect(() => {
    if (!open) return;
    const node = listRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]')[active];
    node?.focus({ preventScroll: true });
  }, [open, active]);

  // The window losing focus or changing size moves the anchor out from under the
  // popup; closing is the only honest reaction.
  React.useEffect(() => {
    if (!open) return;
    const close = (): void => onClose();
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
    };
  }, [open, onClose]);

  // A keyboard close (Escape, Tab, Enter) puts the focus back on the button; a
  // pointer close does not, because the pointer has already chosen where to go.
  const closeFromKeyboard = React.useCallback((): void => {
    anchorRef.current?.focus();
    onClose();
  }, [anchorRef, onClose]);

  // The menu's keys, on the window in the capture phase: they arrive before the
  // application's own shortcuts, and a key the menu handles stops there so the two
  // cannot both react to it. A key the menu does not use passes through untouched.
  React.useEffect(() => {
    if (!open || items.length === 0) return;
    function onKey(e: KeyboardEvent): void {
      const handled = (move: () => void): void => {
        e.preventDefault();
        e.stopImmediatePropagation();
        move();
      };
      if (e.key === 'ArrowDown') { handled(() => setActive((i) => (i + 1) % items.length)); return; }
      if (e.key === 'ArrowUp') { handled(() => setActive((i) => (i - 1 + items.length) % items.length)); return; }
      if (e.key === 'Home') { handled(() => setActive(0)); return; }
      if (e.key === 'End') { handled(() => setActive(items.length - 1)); return; }
      if (e.key === 'Enter' || e.key === ' ') {
        const item = items[active];
        if (item) handled(() => onRun(item));
        return;
      }
      if (e.key === 'Escape' || e.key === 'Tab') handled(closeFromKeyboard);
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, items, active, onRun, closeFromKeyboard]);

  if (!open || spot === null) return null;

  let index = -1;
  return (
    <div className="appmenu-layer" role="presentation" onMouseDown={() => onClose()}>
      <div
        ref={listRef}
        className="appmenu"
        role="menu"
        aria-label={t('menu.title')}
        style={{ top: spot.top, left: spot.left }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {sections.map((section) => (
          <div key={section.id} className="appmenu__section" role="group" aria-label={section.title}>
            {section.title && <p className="appmenu__heading" role="presentation">{section.title}</p>}
            {section.items.map((item) => {
              index += 1;
              const current = index === active;
              const className = `appmenu__item${current ? ' appmenu__item--on' : ''}${item.danger ? ' appmenu__item--danger' : ''}`;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className={className}
                  onMouseEnter={() => setActive(index)}
                  onClick={() => onRun(item)}
                >
                  <span className="appmenu__label">{item.label}</span>
                  {item.shortcut && <span className="appmenu__keys mono">{item.shortcut}</span>}
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
