// Data each pane needs when it becomes visible.
//
// Every navigation path (rail, keyboard and command palette) goes through the same
// loader. Keeping this as a pure list means a new entry path cannot silently open an
// empty Store or Remote pane, and the behaviour is testable without rendering React.
export type PaneLoad = 'catalog' | 'runtime' | 'toolchain' | 'audit';

export function paneLoads(pane: string): PaneLoad[] {
  switch (pane) {
    case 'store': return ['runtime', 'catalog', 'toolchain'];
    case 'remote': return ['audit'];
    default: return [];
  }
}

/** Null means the selected pane is already current; [] means a pane with no entry reads. */
export function paneEntryLoads(current: string, next: string): PaneLoad[] | null {
  return current === next ? null : paneLoads(next);
}
