import React from 'react';
import type { Command } from '../view-model/command-palette.ts';
import {
  groupCommands, moveSelection, searchCommands, setQuery, clampSelection, visibleCommands,
  EMPTY_PALETTE, type PaletteState,
} from '../view-model/command-palette.ts';
import { shortcutLabel, detectPlatform } from '../view-model/command-palette.ts';
import { t } from '../view-model/i18n.ts';

const platform = detectPlatform(typeof navigator !== 'undefined' ? navigator.userAgent : '');

export function CommandPalette({
  open,
  commands,
  onClose,
}: {
  open: boolean;
  commands: Command[];
  onClose: () => void;
}): React.ReactElement | null {
  const [state, setState] = React.useState<PaletteState>(EMPTY_PALETTE);
  const inputRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    if (open) {
      setState(EMPTY_PALETTE);
      // Focus after the element exists so the ring and caret land correctly.
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  const results = React.useMemo(() => searchCommands(state.query, commands), [state.query, commands]);
  const safe = clampSelection(state, results.length);
  const grouped = groupCommands(results);
  // Selection indexes and rendering both follow the visible order: grouping
  // reorders the scored list, so indexing `results` here would run a different
  // command than the row the person clicked or highlighted.
  const ordered = visibleCommands(results);

  if (!open) return null;

  function run(index: number): void {
    const chosen = ordered[index];
    if (!chosen) return;
    onClose();
    chosen.command.run();
  }

  function onKeyDown(e: React.KeyboardEvent): void {
    if (e.key === 'Escape') { e.preventDefault(); onClose(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); setState((s) => moveSelection(s, 1, ordered.length)); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); setState((s) => moveSelection(s, -1, ordered.length)); return; }
    if (e.key === 'Enter') { e.preventDefault(); run(safe.activeIndex); return; }
    if (e.key === 'Tab') { e.preventDefault(); setState((s) => moveSelection(s, e.shiftKey ? -1 : 1, ordered.length)); }
  }

  let flatIndex = -1;
  return (
    <div className="palette-backdrop" onMouseDown={onClose} role="presentation">
      <div
        className="palette"
        role="dialog"
        aria-modal="true"
        aria-label={t('app.commands')}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <input
          ref={inputRef}
          className="palette__input"
          value={state.query}
          placeholder={t('palette.placeholder')}
          aria-label={t('palette.placeholder')}
          onChange={(e) => setState(setQuery(safe, e.target.value))}
        />
        <div className="palette__list" role="listbox">
          {results.length === 0 ? (
            <p className="palette__empty">{t('palette.empty')}</p>
          ) : (
            grouped.map((group) => (
              <div key={group.group} className="palette__group">
                <p className="palette__group-label">{groupLabel(group.group)}</p>
                {group.results.map((hit) => {
                  flatIndex += 1;
                  const index = flatIndex;
                  const active = index === safe.activeIndex;
                  return (
                    <button
                      key={hit.command.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`palette__item${active ? ' palette__item--on' : ''}`}
                      onMouseEnter={() => setState((s) => ({ ...s, activeIndex: index }))}
                      onClick={() => run(index)}
                    >
                      <span className="palette__title">
                        {hit.highlights.length > 0 ? highlight(hit.command.title, hit.highlights) : hit.command.title}
                      </span>
                      {hit.command.shortcut && <span className="palette__keys mono">{hit.command.shortcut}</span>}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
        <p className="palette__foot mono">
          {t('palette.footer', { n: results.length })}
        </p>
      </div>
    </div>
  );
}

/** Command groups are internal identifiers; the interface shows translated names. */
function groupLabel(group: string): string {
  return t(`palette.group.${group.toLowerCase()}`);
}

function highlight(title: string, indexes: number[]): React.ReactNode[] {
  const marks = new Set(indexes);
  return [...title].map((ch, i) => (
    marks.has(i) ? <mark key={i} className="palette__mark">{ch}</mark> : <React.Fragment key={i}>{ch}</React.Fragment>
  ));
}

export { platform, shortcutLabel };
