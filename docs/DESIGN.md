# Design system

How the interface is put together, and why. Read this before changing anything under
`src/renderer/`.

## Principle

**One token layer, one meaning per token, no literals in components.**

Every colour, size, radius, shadow and duration in `styles.css` comes from
`tokens.css`. A theme change or a scale change is therefore a token edit, not a sweep
through components. If a value you need does not exist, add a token — do not inline
it.

## Three tiers

| Tier | Lives in | Meaning | Rule |
|---|---|---|---|
| **Palette** | `--pal-*` | Raw ramps with no meaning. Ten steps per hue, plus alpha neutrals. | Only semantic tokens may reference these. |
| **Semantic** | `--bg-*`, `--text-*`, `--border-*`, `--status-*` | The role a value plays. | Components read only these. |
| **Component** | `--btn-height-*`, `--row-height`, `--card-*` | A small set of deliberate exceptions named after what they style. | Keep it small; prefer a semantic token. |

Scales are separate from colours: `--space-*`, `--radius-*`, `--text-*`,
`--duration-*`, `--shadow-*`.

## Why alpha neutrals

Text and borders are defined as alpha over black (light theme) or white (dark theme):
`--text-primary` is full black, `--text-secondary` is 70%, `--text-tertiary` 50%,
`--text-disabled` 30%. This is what keeps hierarchy even when the same text sits on a
card, an inset panel or a selected row: the step is a ratio, not a fixed grey that
was tuned for one background.

## Two themes, one token set

`[data-theme="dark"]` redefines the same names. Nothing downstream branches on the
theme — there is no `.dark .foo` rule anywhere. `system` sets no attribute at all, so
a `prefers-color-scheme` block takes over until the person chooses explicitly.

`prefers-reduced-motion: reduce` collapses the duration tokens to 0. Motion is
therefore opt-out without touching a single component.

## Scales

| Scale | Values |
|---|---|
| Space | 0, 2, 4, 6, 8, 12, 16, 20, 24, 32, 40, 48 |
| Radius | 3, 5, 8, 12, 16, full |
| Text | 10, 11, 12, 13, 15, 18, 22, 28 |
| Duration | 120 ms, 180 ms, 300 ms |

## One exception

Custom properties cannot be used inside a media query condition, so the single
breakpoint in styles.css keeps a literal 1080px. Everything else in that file is a
token. The same value exists as --narrow-breakpoint for documentation and for any
JavaScript that needs to agree with it.

## Layout

A grid, not floats:

```
sidebar (264px, or 56px collapsed) │ main (1fr) │ inspector (340px, optional)
```

Since 0.8.0 there is one sidebar, not a rail plus a list column: navigation
and the contextual list (the conversation list on the conversations pane)
live in the same 264px sidebar, the way ZCode/DSH/WorkBuddy lay it out. The
inspector is dropped below 1080px so the main column never gets squeezed, and
it starts closed on the conversations pane so the chat keeps the full width.
The sidebar collapses rather than disappearing, because the panes must stay
one click away. The tab bar above the main column scrolls sideways by
adjusting its own `scrollLeft` only — never `scrollIntoView`, which would
also scroll the page body on every re-render.

## Component vocabulary

One component per job, variants as props:

`Card` · `Row` · `Badge` · `Button` · `Field` · `EmptyState` · `Banner` · `Markdown` ·
`CommandPalette` · `ToastStack` · `Inspector` · `UsageChart`

The renderer never uses `dangerouslySetInnerHTML`. Markdown is parsed into a token
stream (`view-model/markdown.ts`) and built into React elements, so model output
cannot inject markup. Unsafe link schemes degrade to plain text.

## Verification

Anything with logic lives in `src/renderer/view-model/` as pure functions and is
covered by tests: markdown parsing, command ranking and keyboard movement, toast
queue behaviour, message action availability, chart geometry, theme resolution.
Components stay presentational, which is why there is no browser test for them.

## What this was informed by

The layout and token approach were shaped by inspecting two harness applications
installed on this machine (`ZCode`, `WorkBuddy`) and by the live UI structure of
DeepSeek Harness. Concretely borrowed **ideas**, not assets or code:

- a three-tier token system with alpha-based text hierarchy
- a full radius/space/type scale rather than a handful of ad hoc values
- one token set serving both themes
- a docked inspector column, a command palette, and a usage chart

No colours, icons, copy, class names or code were taken from those applications. The
palette, the mark, the component names and every rule in `styles.css` are written for
this project.
