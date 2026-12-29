// Horizontal tab-bar scrolling, computed without touching any other scroller.
//
// The active tab used to call `scrollIntoView({ block: 'nearest' })` from an
// inline ref callback. React runs inline refs on every render, and
// scrollIntoView scrolls *every* scrollable ancestor — so any re-render (for
// example clicking "check for updates" in Settings) yanked the page body back
// to the top. The only thing that ever needs to move is the tab bar itself,
// and only sideways, so the adjustment is computed here as a pure function of
// the bar's own geometry and applied to its `scrollLeft` alone.

export interface TabBarGeometry {
  /** the tab bar's current horizontal scroll offset */
  scrollLeft: number;
  /** the tab bar's visible width */
  clientWidth: number;
  /** the active tab's left edge, relative to the tab bar's content box */
  tabLeft: number;
  /** the active tab's width */
  tabWidth: number;
}

/**
 * The `scrollLeft` that brings the active tab fully into the tab bar's view,
 * moving as little as possible: unchanged when the tab is already visible,
 * aligned to its left edge when it is cut off on the left (or wider than the
 * bar), and to its right edge when it is cut off on the right.
 */
export function tabBarScrollLeft({ scrollLeft, clientWidth, tabLeft, tabWidth }: TabBarGeometry): number {
  if (tabLeft < scrollLeft) return tabLeft;
  if (tabWidth >= clientWidth) return tabLeft;
  const tabRight = tabLeft + tabWidth;
  const viewRight = scrollLeft + clientWidth;
  if (tabRight > viewRight) return tabRight - clientWidth;
  return scrollLeft;
}
