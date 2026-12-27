// The window actions behind the app menu, and the shortcuts that replaced the menu
// bar's accelerators. Both are pure functions over a window interface, so every case
// below runs without Electron. The key shapes are the ones Electron 45.4.1 reported
// for real key presses on Windows, recorded while verifying the 0.7.5 change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  ZOOM_STEP,
  attachWindowShortcuts,
  performWindowAction,
  shortcutForInput,
  type KeyInput,
  type WindowTarget,
} from '../src/shell/window-actions.ts';
import { DESKTOP_WINDOW_ACTIONS } from '../src/contracts/ipc.ts';

const WIN = 'win32';

/** A window that records what was done to it instead of doing it. */
function fakeWindow(state: { zoom?: number; fullscreen?: boolean; maximized?: boolean } = {}) {
  const calls: string[] = [];
  const target: WindowTarget & { calls: string[]; zoom: number } = {
    calls,
    zoom: state.zoom ?? 0,
    reload: () => { calls.push('reload'); },
    reloadIgnoringCache: () => { calls.push('reloadIgnoringCache'); },
    getZoomLevel: () => target.zoom,
    setZoomLevel: (level) => { target.zoom = level; calls.push(`setZoomLevel(${level})`); },
    isFullScreen: () => state.fullscreen ?? false,
    setFullScreen: (on) => { calls.push(`setFullScreen(${on})`); state.fullscreen = on; },
    toggleDevTools: () => { calls.push('toggleDevTools'); },
    minimize: () => { calls.push('minimize'); },
    isMaximized: () => state.maximized ?? false,
    maximize: () => { calls.push('maximize'); state.maximized = true; },
    unmaximize: () => { calls.push('unmaximize'); state.maximized = false; },
    close: () => { calls.push('close'); },
  };
  return target;
}

const key = (input: Partial<KeyInput>): KeyInput => ({
  type: 'keyDown', key: '', code: '', control: false, shift: false, alt: false, meta: false, ...input,
});

test('window actions: every action does its one thing to the window', () => {
  // Recorded by method name: force-reload and toggle-devtools map onto one call each.
  const renamed: Record<string, string> = { 'force-reload': 'reloadIgnoringCache', 'toggle-devtools': 'toggleDevTools' };
  for (const action of ['reload', 'force-reload', 'toggle-devtools', 'minimize', 'close'] as const) {
    const w = fakeWindow();
    performWindowAction(w, action);
    assert.deepEqual(w.calls, [renamed[action] ?? action]);
  }

  const zoom = fakeWindow({ zoom: 1 });
  performWindowAction(zoom, 'zoom-in');
  performWindowAction(zoom, 'zoom-in');
  performWindowAction(zoom, 'zoom-out');
  performWindowAction(zoom, 'zoom-reset');
  assert.deepEqual(zoom.calls, [
    `setZoomLevel(${1 + ZOOM_STEP})`, `setZoomLevel(${1 + 2 * ZOOM_STEP})`,
    `setZoomLevel(${1 + ZOOM_STEP})`, 'setZoomLevel(0)',
  ]);

  const screen = fakeWindow({ fullscreen: false });
  performWindowAction(screen, 'toggle-fullscreen');
  performWindowAction(screen, 'toggle-fullscreen');
  assert.deepEqual(screen.calls, ['setFullScreen(true)', 'setFullScreen(false)']);

  const size = fakeWindow({ maximized: false });
  performWindowAction(size, 'toggle-maximize');
  performWindowAction(size, 'toggle-maximize');
  assert.deepEqual(size.calls, ['maximize', 'unmaximize']);
});

test('window actions: the list covers what the old File/View/Window bar did, plus quit', () => {
  // File → Exit, View → Reload / Force Reload / Toggle Developer Tools / Actual Size /
  // Zoom In / Zoom Out / Toggle Full Screen, Window → Minimize / Zoom / Close.
  for (const action of [
    'quit', 'reload', 'force-reload', 'toggle-devtools', 'zoom-reset', 'zoom-in', 'zoom-out',
    'toggle-fullscreen', 'minimize', 'toggle-maximize', 'close',
  ]) {
    assert.ok((DESKTOP_WINDOW_ACTIONS as readonly string[]).includes(action), `${action} is a window action`);
  }
  assert.equal(DESKTOP_WINDOW_ACTIONS.length, 11);
});

test('shortcuts: the keys the menu bar used to carry are mapped, from the shapes Electron reports', () => {
  const cases: [KeyInput, string | null][] = [
    // View → Zoom In. The old bar only answered the "+" character; Ctrl+= and the numpad
    // key are the ones people press, so they zoom too.
    [key({ key: '=', code: 'Equal', control: true }), 'zoom-in'],
    [key({ key: '+', code: 'Equal', control: true, shift: true }), 'zoom-in'],
    [key({ key: '+', code: 'NumpadAdd', control: true }), 'zoom-in'],
    [key({ key: '+', code: 'NumpadAdd', control: true, shift: true }), 'zoom-in'],
    // View → Zoom Out / Actual Size.
    [key({ key: '-', code: 'Minus', control: true }), 'zoom-out'],
    [key({ key: '-', code: 'NumpadSubtract', control: true }), 'zoom-out'],
    // View → Toggle Full Screen.
    [key({ key: 'F11', code: 'F11' }), 'toggle-fullscreen'],
    // View → Toggle Developer Tools; F12 is the key that survives an input method.
    [key({ key: 'F12', code: 'F12' }), 'toggle-devtools'],
    [key({ key: 'I', code: 'KeyI', control: true, shift: true }), 'toggle-devtools'],
    // View → Force Reload.
    [key({ key: 'R', code: 'KeyR', control: true, shift: true }), 'force-reload'],
    // Window → Minimize / Close.
    [key({ key: 'm', code: 'KeyM', control: true }), 'minimize'],
    [key({ key: 'w', code: 'KeyW', control: true }), 'close'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(shortcutForInput(input, WIN), expected, `${input.code} ctrl=${input.control} shift=${input.shift}`);
    assert.equal(shortcutForInput(input, 'linux'), expected, 'Linux shares the Windows behaviour');
  }
});

test('shortcuts: chords the page owns, and chords nobody claimed, are left alone', () => {
  const untouched: [string, KeyInput][] = [
    ['Ctrl+R is the renderer\'s data refresh', key({ key: 'r', code: 'KeyR', control: true })],
    ['Ctrl+0 is "go to MCP tools" outside a text field', key({ key: '0', code: 'Digit0', control: true })],
    ['Ctrl+Shift+0', key({ key: ')', code: 'Digit0', control: true, shift: true })],
    ['Ctrl+I toggles the inspector in the page', key({ key: 'i', code: 'KeyI', control: true })],
    ['Ctrl+Shift+M', key({ key: 'M', code: 'KeyM', control: true, shift: true })],
    ['Ctrl+Shift+W', key({ key: 'W', code: 'KeyW', control: true, shift: true })],
    ['Alt+F4 belongs to the OS', key({ key: 'F4', code: 'F4', alt: true })],
    ['Ctrl+Alt+R', key({ key: 'r', code: 'KeyR', control: true, alt: true })],
    ['Ctrl+= with Alt', key({ key: '=', code: 'Equal', control: true, alt: true })],
    ['an unmodified letter', key({ key: 'm', code: 'KeyM' })],
    ['F5 was never a shortcut here', key({ key: 'F5', code: 'F5' })],
    ['key releases never trigger anything', key({ type: 'keyUp', key: 'F11', code: 'F11' })],
    ['Ctrl+W as a char event', { ...key({ key: 'w', code: 'KeyW', control: true }), type: 'char' }],
  ];
  for (const [why, input] of untouched) {
    assert.equal(shortcutForInput(input, WIN), null, why);
  }
});

test('shortcuts: a held key repeats for zoom and for nothing else', () => {
  assert.equal(shortcutForInput(key({ key: '=', code: 'Equal', control: true, isAutoRepeat: true }), WIN), 'zoom-in');
  assert.equal(shortcutForInput(key({ key: '-', code: 'Minus', control: true, isAutoRepeat: true }), WIN), 'zoom-out');
  for (const input of [
    key({ key: 'F11', code: 'F11', isAutoRepeat: true }),
    key({ key: 'F12', code: 'F12', isAutoRepeat: true }),
    key({ key: 'I', code: 'KeyI', control: true, shift: true, isAutoRepeat: true }),
    key({ key: 'R', code: 'KeyR', control: true, shift: true, isAutoRepeat: true }),
    key({ key: 'm', code: 'KeyM', control: true, isAutoRepeat: true }),
    key({ key: 'w', code: 'KeyW', control: true, isAutoRepeat: true }),
  ]) {
    assert.equal(shortcutForInput(input, WIN), null, `a held ${input.code} must not repeat ${shortcutForInput({ ...input, isAutoRepeat: false }, WIN)}`);
  }
});

test('shortcuts: macOS keeps its system menu bar, so nothing is claimed there', () => {
  for (const input of [
    key({ key: '=', code: 'Equal', control: true }),
    key({ key: 'F11', code: 'F11' }),
    key({ key: 'w', code: 'KeyW', control: true }),
  ]) {
    assert.equal(shortcutForInput(input, 'darwin'), null);
  }
  // Command is the macOS primary key and is never treated as Control.
  assert.equal(shortcutForInput(key({ key: 'w', code: 'KeyW', meta: true }), WIN), null);
});

test('shortcuts: the listener consumes a claimed key and lets everything else through', () => {
  type Listener = (event: { preventDefault(): void }, input: KeyInput) => void;
  // Collected in a list: a variable assigned inside the callback would be narrowed
  // to its initial value by the typechecker, which does not follow closures.
  const subscribed: Listener[] = [];
  const source = {
    on(event: string, listener: Listener) {
      assert.equal(event, 'before-input-event');
      subscribed.push(listener);
    },
  };
  const performed: string[] = [];
  const listener = attachWindowShortcuts(source, (action) => { performed.push(action); }, WIN);
  assert.equal(subscribed.length, 1, 'the listener is subscribed once');
  assert.equal(listener, subscribed[0], 'the listener is returned so it can be removed later');
  const handler = subscribed[0]!;

  let prevented = 0;
  const event = { preventDefault: () => { prevented += 1; } };
  handler(event, key({ key: '=', code: 'Equal', control: true }));
  handler(event, key({ key: 'F11', code: 'F11' }));
  handler(event, key({ key: 'r', code: 'KeyR', control: true }));
  handler(event, key({ key: 'c', code: 'KeyC', control: true }));
  assert.deepEqual(performed, ['zoom-in', 'toggle-fullscreen']);
  assert.equal(prevented, 2, 'only the two claimed keys are consumed');
});

test('shell: the desktop removes the menu bar, restores its keys and owns the window', () => {
  // main.ts needs Electron to load, so its wiring is asserted on the source, the way
  // tests/shell-lifecycle.test.ts does for the rest of startup.
  const shell = readFileSync(fileURLToPath(new URL('../src/shell/main.ts', import.meta.url)), 'utf8');
  const removedAt = shell.indexOf('Menu.setApplicationMenu(null)');
  // The first window of the app, not the one a notification can bring back later.
  const windowAt = shell.indexOf("note('creating window'");
  assert.ok(windowAt >= 0, 'the window-creation step is found');
  assert.ok(removedAt >= 0, 'the default File/Edit/View/Window bar is removed');
  assert.ok(removedAt < windowAt, 'it is removed before the first window is created, so it never shows');
  assert.match(shell, /if \(process\.platform !== 'darwin'\) \{\s*Menu\.setApplicationMenu\(null\);/,
    'macOS keeps the system menu bar: Cmd+C/V have no other route there');
  assert.match(shell, /attachWindowShortcutsTo\(\s*win/, 'every window gets the restored accelerators');
  assert.match(shell, /host\.desktopController = createDesktopController\(/,
    'the host must be given a window controller; without it every app-menu item answers "not available"');
});
