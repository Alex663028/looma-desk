import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMarkdown, parseInline, isSafeHref, markdownToPlainText, blockText,
} from '../src/renderer/view-model/markdown.ts';
import {
  scoreMatch, searchCommands, groupCommands, visibleCommands, moveSelection, setQuery, clampSelection,
  matchesChord, detectPlatform, shortcutLabel, EMPTY_PALETTE, type Command,
} from '../src/renderer/view-model/command-palette.ts';
import {
  makeToast, pushToast, dismissToast, expireToasts, describeToast, toRows, MAX_TOASTS,
} from '../src/renderer/view-model/toasts.ts';
import {
  actionsFor, groupTurns, latestAgentMessageId, composerAffordances,
} from '../src/renderer/view-model/message-actions.ts';
import type { Message } from '../src/contracts/domain.ts';
import { t } from '../src/renderer/view-model/i18n.ts';

// --- markdown ----------------------------------------------------------------

test('markdown: paragraphs, headings and rules', () => {
  const blocks = parseMarkdown('# Title\n\nHello there.\n\n---\n\n## Sub');
  assert.deepEqual(blocks.map((b) => b.kind), ['heading', 'paragraph', 'rule', 'heading']);
  assert.equal((blocks[0] as { level: number }).level, 1);
  assert.equal((blocks[3] as { level: number }).level, 2);
  assert.equal(blockText(blocks[1]!), 'Hello there.');
});

test('markdown: fenced code is captured verbatim and never interpreted', () => {
  const source = '```ts\nconst a = **not bold**;\n# not a heading\n```';
  const blocks = parseMarkdown(source);
  assert.equal(blocks.length, 1);
  const code = blocks[0] as { kind: 'code'; language: string; text: string };
  assert.equal(code.kind, 'code');
  assert.equal(code.language, 'ts');
  assert.equal(code.text, 'const a = **not bold**;\n# not a heading');
});

test('markdown: an unterminated fence still yields its content', () => {
  const blocks = parseMarkdown('```\nstill code');
  assert.equal(blocks[0]?.kind, 'code');
  assert.equal((blocks[0] as { text: string }).text, 'still code');
});

test('markdown: inline spans survive in the right order', () => {
  const spans = parseInline('a `code` **bold** *it* ~~gone~~ [x](https://e.com)');
  assert.deepEqual(spans.map((s) => s.kind), ['text', 'code', 'text', 'strong', 'text', 'em', 'text', 'strike', 'text', 'link']);
  const link = spans.find((s) => s.kind === 'link') as { text: string; href: string };
  assert.equal(link.href, 'https://e.com');
});

test('markdown: unsafe link schemes are rendered as plain text', () => {
  assert.equal(isSafeHref('https://ok.test'), true);
  assert.equal(isSafeHref('/local'), true);
  assert.equal(isSafeHref('#anchor'), true);
  assert.equal(isSafeHref('javascript:alert(1)'), false);
  assert.equal(isSafeHref('data:text/html,<script>'), false);
  const spans = parseInline('[click](javascript:alert(1))');
  assert.equal(spans.some((s) => s.kind === 'link'), false, 'must not produce a link');
  assert.match(spans.map((s) => s.text).join(''), /javascript:alert\(1\)/, 'but stays visible');
});

test('markdown: lists, ordered lists and quotes', () => {
  const blocks = parseMarkdown('- one\n- two\n\n1. first\n2. second\n\n> quoted line');
  assert.deepEqual(blocks.map((b) => b.kind), ['list', 'list', 'quote']);
  assert.deepEqual((blocks[0] as { items: unknown[] }).items.length, 2);
  assert.equal((blocks[1] as { ordered: boolean }).ordered, true);
  assert.equal(blockText(blocks[2]!), 'quoted line');
});

test('markdown: plain text extraction strips all syntax', () => {
  assert.equal(markdownToPlainText('**bold** and `code`'), 'bold and code');
  assert.equal(markdownToPlainText('# H\n\nbody'), 'H\nbody');
});

test('markdown: hostile input cannot break out or hang', () => {
  // A lone special character must not be swallowed or loop forever.
  assert.equal(markdownToPlainText('*'), '*');
  assert.equal(markdownToPlainText('```'), '');
  const many = '*'.repeat(500);
  assert.doesNotThrow(() => parseMarkdown(many));
  // Script tags are just text in this model; the renderer never injects HTML.
  assert.equal(markdownToPlainText('<script>alert(1)</script>'), '<script>alert(1)</script>');
});

// --- command palette ---------------------------------------------------------

function cmd(id: string, title: string, group: Command['group'], extra: Partial<Command> = {}): Command {
  return { id, title, group, run: () => {}, ...extra };
}

test('palette: exact and prefix matches beat scattered ones', () => {
  const commands = [
    cmd('1', 'Go to Conversations', 'Go'),
    cmd('2', 'New agent', 'Agent'),
    cmd('3', 'Toggle remote access', 'Remote'),
  ];
  const prefix = searchCommands('new', commands);
  assert.equal(prefix[0]?.command.id, '2');

  const direct = searchCommands('conversations', commands);
  assert.equal(direct[0]?.command.id, '1');

  // Subsequence still finds it.
  const loose = searchCommands('gc', commands);
  assert.ok(loose.some((r) => r.command.id === '1'), 'subsequence match works');
});

test('palette: empty query lists everything and availability filters', () => {
  const commands = [
    cmd('1', 'Always', 'Go'),
    cmd('2', 'Only sometimes', 'Go', { available: () => false }),
  ];
  const all = searchCommands('', commands);
  assert.equal(all.length, 1, 'unavailable commands are hidden even for an empty query');
  assert.equal(all[0]?.command.title, 'Always');
});

test('palette: no match returns nothing rather than everything', () => {
  const commands = [cmd('1', 'Alpha', 'Go')];
  assert.deepEqual(searchCommands('zzzz', commands), []);
});

test('palette: groups render in a fixed order', () => {
  const commands = [
    cmd('a', 'Remote thing', 'Remote'),
    cmd('b', 'Go thing', 'Go'),
    cmd('c', 'Agent thing', 'Agent'),
  ];
  const grouped = groupCommands(searchCommands('thing', commands));
  assert.deepEqual(grouped.map((g) => g.group), ['Go', 'Agent', 'Remote']);
});

test('palette: visible order is what selection indexes into', () => {
  // Score order (Remote, Go, Agent) differs from render order (Go, Agent,
  // Remote). Enter on row 0 must run Go, which is the row shown highlighted.
  const scored = [
    { command: cmd('remote', 'Remote thing', 'Remote'), score: 900, highlights: [] },
    { command: cmd('go', 'Go thing', 'Go'), score: 500, highlights: [] },
    { command: cmd('agent', 'Agent thing', 'Agent'), score: 300, highlights: [] },
  ];
  const visible = visibleCommands(scored);
  assert.deepEqual(visible.map((r) => r.command.id), ['go', 'agent', 'remote']);
  assert.equal(visible[moveSelection(EMPTY_PALETTE, 0, visible.length).activeIndex]?.command.id, 'go');
  assert.equal(visible[moveSelection(EMPTY_PALETTE, 1, visible.length).activeIndex]?.command.id, 'agent');
});

test('palette: keyboard navigation wraps and clamps', () => {
  let state = EMPTY_PALETTE;
  state = moveSelection(state, 1, 3);
  assert.equal(state.activeIndex, 1);
  state = moveSelection(state, 2, 3);
  assert.equal(state.activeIndex, 0, 'wraps past the end');
  state = moveSelection(state, -1, 3);
  assert.equal(state.activeIndex, 2, 'wraps before the start');

  const typed = setQuery({ query: '', activeIndex: 2 }, 'ne');
  assert.equal(typed.activeIndex, 0, 'typing resets the selection');

  assert.equal(clampSelection({ query: '', activeIndex: 9 }, 3).activeIndex, 2);
  assert.equal(clampSelection({ query: '', activeIndex: 1 }, 0).activeIndex, 0);
});

test('palette: platform-aware chords and labels', () => {
  assert.equal(detectPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X)'), 'mac');
  assert.equal(detectPlatform('Mozilla/5.0 (Windows NT 10.0)'), 'other');

  const event = { key: 'k', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false };
  assert.equal(matchesChord(event, { key: 'k', ctrl: true }, 'other'), true);
  assert.equal(matchesChord(event, { key: 'k', ctrl: true }, 'mac'), false, 'mac wants Cmd');
  assert.equal(matchesChord({ ...event, shiftKey: true }, { key: 'k', ctrl: true }, 'other'), false);

  assert.equal(shortcutLabel({ key: 'k', ctrl: true }, 'other'), 'Ctrl+K');
  assert.equal(shortcutLabel({ key: 'k', ctrl: true }, 'mac'), '⌘K');
});

// --- toasts -----------------------------------------------------------------

test('toasts: identical messages collapse and count', () => {
  let queue = [makeToast('t1', 'info', 'Saved', 1000)];
  queue = pushToast(queue, makeToast('t2', 'info', 'Saved', 2000));
  assert.equal(queue.length, 1, 'duplicates collapse');
  assert.equal(queue[0]?.repeats, 2);
  assert.equal(queue[0]?.createdAt, 2000, 'timestamp refreshes');
  assert.match(describeToast(queue[0]!), /2 times/);
});

test('toasts: the queue is bounded and newest first', () => {
  let queue: ReturnType<typeof makeToast>[] = [];
  for (let i = 0; i < MAX_TOASTS + 3; i += 1) {
    queue = pushToast(queue, makeToast(`t${i}`, 'info', `message ${i}`, i));
  }
  assert.equal(queue.length, MAX_TOASTS);
  assert.equal(queue[0]?.message, `message ${MAX_TOASTS + 2}`);
});

test('toasts: errors last longer than info', () => {
  const info = makeToast('a', 'info', 'x', 0);
  const error = makeToast('b', 'error', 'y', 0);
  assert.ok(error.ttlMs > info.ttlMs);
  assert.match(describeToast(error), /^Error:/);
});

test('toasts: expiry respects ttl and never-expiring entries', () => {
  const queue = [
    makeToast('a', 'info', 'short', 0, 1000),
    makeToast('b', 'error', 'sticky', 0, 0),
  ];
  assert.equal(expireToasts(queue, 500).length, 2);
  const later = expireToasts(queue, 5000);
  assert.equal(later.length, 1);
  assert.equal(later[0]?.id, 'b', 'ttl 0 survives');
});

test('toasts: empty message is rejected and dismissal works', () => {
  assert.throws(() => makeToast('x', 'info', '   ', 0));
  const queue = [makeToast('a', 'info', 'x', 0), makeToast('b', 'info', 'y', 0)];
  assert.equal(dismissToast(queue, 'a').length, 1);
  assert.equal(toRows(queue).length, 2);
});

// --- message actions --------------------------------------------------------

const agentMsg = (id: string): Message => ({
  id, eventId: id, groupId: 'g', author: { kind: 'agent', agentId: 'a1' },
  body: 'hi', kind: 'text', replyTo: null, mentions: [], createdAt: 0, usage: null, inert: false,
});
const humanMsg = (id: string): Message => ({
  id, eventId: id, groupId: 'g', author: { kind: 'human' },
  body: 'hello', kind: 'text', replyTo: null, mentions: [], createdAt: 0, usage: null, inert: false,
});

test('actions: read-only devices can only copy', () => {
  const actions = actionsFor(agentMsg('m1'), { running: false, canWrite: false, isLatestAgent: true });
  assert.deepEqual(actions.map((a) => a.action), ['copy']);
});

test('actions: retry only on the latest agent reply and only when idle', () => {
  const latest = actionsFor(agentMsg('m1'), { running: false, canWrite: true, isLatestAgent: true });
  assert.ok(latest.some((a) => a.action === 'retry'));

  const notLatest = actionsFor(agentMsg('m1'), { running: false, canWrite: true, isLatestAgent: false });
  assert.ok(!notLatest.some((a) => a.action === 'retry'));

  const busy = actionsFor(agentMsg('m1'), { running: true, canWrite: true, isLatestAgent: true });
  assert.ok(!busy.some((a) => a.action === 'retry'), 'no retry while running');
  assert.ok(busy.some((a) => a.action === 'stop'), 'stop appears while running');
});

test('actions: stop asks for confirmation', () => {
  const stop = actionsFor(agentMsg('m1'), { running: true, canWrite: true, isLatestAgent: false })
    .find((a) => a.action === 'stop');
  assert.equal(stop?.confirm, true);
});

test('actions: a budget stop suppresses retry without suppressing copy or quote', () => {
  const actions = actionsFor(agentMsg('m1'), {
    running: false, canWrite: true, isLatestAgent: true, canRetry: false,
  });
  assert.deepEqual(actions.map((a) => a.action), ['copy', 'quote']);
});

test('turns: a turn is one human message plus the replies it produced', () => {
  const messages = [humanMsg('h1'), agentMsg('a1'), agentMsg('a2'), humanMsg('h2'), agentMsg('a3')];
  const groups = groupTurns(messages);
  assert.equal(groups.length, 2, 'two human messages means two turns');
  assert.deepEqual(groups.map((g) => g.size), [3, 2]);
  assert.deepEqual(groups.map((g) => g.by), ['human', 'human']);
  assert.deepEqual(groups.map((g) => g.start), [0, 3]);
});

test('turns: latest agent message is found from the end', () => {
  const messages = [agentMsg('a1'), humanMsg('h1'), agentMsg('a2')];
  assert.equal(latestAgentMessageId(messages), 'a2');
  assert.equal(latestAgentMessageId([humanMsg('h1')]), null);
  assert.equal(latestAgentMessageId([]), null);
});

test('composer: read-only says why, and a budget stop blocks sending', () => {
  const readOnly = composerAffordances({ modelLabel: null, canWrite: false, tokensLeft: null, agents: 2 });
  assert.equal(readOnly.canSend, false);
  assert.equal(readOnly.blockedReasonKey, 'groups.readOnly');
  assert.equal(readOnly.blockedReason, t('groups.readOnly'));

  const exhausted = composerAffordances({ modelLabel: 'gpt-4o-mini', canWrite: true, tokensLeft: 0, agents: 2 });
  assert.equal(exhausted.canSend, false);
  assert.equal(exhausted.blockedReasonKey, 'groups.budgetWarning');
  assert.notEqual(exhausted.blockedReason, 'groups.budgetWarning', 'the key is translated for display');

  // A ledger hard stop can outlive the cap that caused it. Unlimited token headroom
  // must not make the composer usable again while that stop is still restored.
  const restored = composerAffordances({
    modelLabel: 'gpt-4o-mini', canWrite: true, tokensLeft: null, agents: 2, budgetStopped: true,
  });
  assert.equal(restored.canSend, false);
  assert.equal(restored.blockedReasonKey, 'groups.budgetWarning');

  const low = composerAffordances({ modelLabel: 'gpt-4o-mini', canWrite: true, tokensLeft: 500, agents: 2 });
  assert.equal(low.canSend, true);
  assert.equal(low.budgetWarningKey, 'groups.lowTokens');

  const fine = composerAffordances({ modelLabel: null, canWrite: true, tokensLeft: null, agents: 2 });
  assert.equal(fine.canSend, true);
  assert.equal(fine.modelLabel, 'offline mock');
  assert.equal(fine.budgetWarningKey, null);
});

// --- conversation pane layout (regression: small-box chat, cannot create) ---
test('conversation pane fills the pane and single-agent creation is allowed', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../src/renderer/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.main__body:has\(> \.panel--conversation\) \{ overflow: hidden; padding: 0; \}/);
  assert.match(css, /\.panel--conversation \{\s+height: 100%;/);
  assert.match(css, /\.card--conversation \.card__body \{\s+flex: 1; min-height: 0; overflow-y: auto;/);
  assert.match(css, /\.panel__detail--conversation \.composer \{\s+flex-shrink: 0; width: 100%;/);
  const list = readFileSync(new URL('../src/renderer/panels/group/GroupListCard.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(list, /picked\.length < 2/);
  assert.match(list, /picked\.length < 1/);
});

// --- conversation window: agent-client chat style (DSH/ZCode/WorkBuddy) ---
test('chat style: user bubbles right, agent full-width, welcome cards, round send', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../src/renderer/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.msg--human \{\s+align-self: flex-end; max-width: 75%;/);
  assert.match(css, /\.msg \{ background: transparent; border-left: 0;/);
  assert.match(css, /\.composer__send \{\s+width: 34px; height: 34px; border-radius: var\(--radius-full\);/);
  assert.match(css, /\.chat-welcome \{/);
  assert.match(css, /\.suggest-grid \{ display: grid;/);
  const timeline = readFileSync(new URL('../src/renderer/panels/group/GroupTimeline.tsx', import.meta.url), 'utf8');
  assert.match(timeline, /chat-welcome__title/);
  assert.match(timeline, /groups\.suggest4/);
  assert.match(timeline, /msg__toolkind/);
  const list = readFileSync(new URL('../src/renderer/panels/group/GroupListCard.tsx', import.meta.url), 'utf8');
  assert.match(list, /groups\.searchPlaceholder/);
  assert.match(list, /conv-rows__head/);
});

// --- conversation width: inspector must not squeeze the chat (2026-12-28) ---
test('conversation pane: inspector closed by default, wide content column', async () => {
  const { readFileSync } = await import('node:fs');
  const app = readFileSync(new URL('../src/renderer/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /useState\(false\);/);
  assert.match(app, /setInspectorOpen\(next !== 'conversations'\)/);
  const css = readFileSync(new URL('../src/renderer/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.card--conversation \.timeline \{\s+width: 100%; max-width: 1040px;/);
  assert.match(css, /\.panel__detail--conversation \.composer \{\s+flex-shrink: 0; width: 100%; max-width: 1040px;/);
});

// --- simulated-human test round findings (2026-12-29) ---
test('titles single-line ellipsis, tabbar shrinks/scrolls, create form collapses, model label is the binding', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
  const css = read('../src/renderer/styles.css');
  assert.match(css, /\.card__title \{[^}]*white-space: nowrap; overflow: hidden; text-overflow: ellipsis;/);
  assert.match(css, /\.row__name \{[^}]*white-space: nowrap; overflow: hidden; text-overflow: ellipsis;/);
  assert.match(css, /\.tabbar \{[^}]*flex: 1 1 auto;[^}]*overflow-x: auto;/);
  const app = read('../src/renderer/App.tsx');
  // Regression: an inline ref calling scrollIntoView on every render also
  // scrolled the page body, so any re-render (e.g. check-for-updates in
  // Settings) jumped the page to the top. Only the tab bar may move, and
  // only sideways via its own scrollLeft.
  assert.doesNotMatch(app, /\.scrollIntoView\(/);
  assert.match(app, /tabBarScrollLeft/);
  assert.match(app, /bar\.scrollLeft =/);
  const list = read('../src/renderer/panels/group/GroupListCard.tsx');
  assert.match(list, /useState\(groups\.length === 0\)/);
  assert.match(list, /setCreateOpen\(true\)/);
  const panel = read('../src/renderer/panels/GroupPanel.tsx');
  assert.match(panel, /a\.model\.model\.trim\(\)/);
  assert.match(panel, /models\.unbound/);
  assert.doesNotMatch(panel, /bound\[0\]!\.displayName/);
});

// --- 0.8 single-sidebar shell (2026-12-29) ---
test('shell: one sidebar hosts nav + contextual list, conversation list not duplicated', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
  const app = read('../src/renderer/App.tsx');
  assert.doesNotMatch(app, /className="sidebar"/);
  assert.match(app, /rail__context/);
  assert.match(app, /<GroupListCard/);
  assert.match(app, /hideList/);
  const css = read('../src/renderer/styles.css');
  assert.match(css, /\.app \{ grid-template-columns: var\(--rail-width\) minmax\(0, 1fr\); \}/);
  assert.match(css, /\.panel--conversation-solo \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  const tokens = read('../src/renderer/tokens.css');
  assert.match(tokens, /--rail-width: 264px;/);
});

// --- 0.8.3: new-conversation button clipped in the single sidebar ---
test('sidebar: create card cannot shrink, new button is a full-width row', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
  const css = read('../src/renderer/styles.css');
  // Fixed head/foot, one scrolling middle: the list scrolls, nothing overlaps.
  assert.match(css, /\.rail__brand, \.rail__nav, \.rail__foot \{ flex-shrink: 0; \}/);
  assert.match(css, /\.rail__convlist \{ flex: 1; min-height: 0; overflow-y: auto;/);
  // Regression: flex children shrink by default, so the create card was
  // compressed and its button cut in half on short windows.
  assert.match(css, /\.rail__convlist > \.card \{ flex-shrink: 0; \}/);
  assert.match(css, /\.conv-new-btn \{\s+width: 100%; height: var\(--btn-height-lg\); flex-shrink: 0;/);
  const list = read('../src/renderer/panels/group/GroupListCard.tsx');
  assert.match(list, /className="conv-new-btn"/);
});

test('sidebar fixed, new-conversation always visible (0.8.4)', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
  const css = read('../src/renderer/styles.css');
  assert.match(css, /\.rail \{ position: sticky; top: 0; height: 100vh;/);
  assert.match(css, /\.rail__convlist > \.card:first-child \{ position: sticky; top: 0;/);
  const app = read('../src/renderer/App.tsx');
  assert.match(app, /conv-new-btn rail__new/);
  assert.match(app, /createSignal=\{newConvSignal\}/);
});

// --- 0.8.8: left menu scrolled away as the conversation grew ---
test('frame: document never scrolls, rail fixed full-height, main scrolls alone', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../src/renderer/styles.css', import.meta.url), 'utf8');
  // Regression: .app had no bounded grid row, so long content stretched the
  // row past the viewport, the document scrolled, and the sticky rail was
  // clipped by the .app box — menu only visible back at the very top.
  assert.match(css, /html, body, #root \{ height: 100dvh; overflow: hidden; \}/);
  assert.match(css, /\.app \{\s+height: 100dvh; max-height: 100dvh;\s+grid-template-rows: minmax\(0, 1fr\);\s+overflow: hidden;\s+\}/);
  assert.match(css, /\.rail \{\s+position: sticky; top: 0; align-self: stretch;\s+height: 100dvh; max-height: 100dvh; min-height: 0;\s+overflow: hidden;\s+\}/);
  assert.match(css, /\.main \{\s+height: 100dvh; max-height: 100dvh; min-height: 0;\s+overflow: hidden;\s+\}/);
  // The conversation/main pane is the only scroller; wheel does not chain out.
  assert.match(css, /\.main__body \{\s+flex: 1; min-height: 0;\s+overflow-y: auto; overscroll-behavior: contain;\s+\}/);
  assert.match(css, /\.rail__convlist, \.rail__context \.sidebar__list \{ overscroll-behavior: contain; \}/);
});
