// The app menu behind the rail's menu button: what it lists, in which language, and
// how it reaches the desktop window. The menu is a pure model, so all of this runs
// without a browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DESKTOP_WINDOW_ACTIONS, IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { AppStore } from '../src/renderer/state/app-store.ts';
import {
  buildAppMenu, detectDesktopShell, windowActionsOf, type AppMenuItem, type AppMenuSection,
} from '../src/renderer/view-model/app-menu.ts';
import { allKeys, missingKeys, setLocale } from '../src/renderer/view-model/i18n.ts';

const itemsOf = (sections: AppMenuSection[]): AppMenuItem[] => sections.flatMap((section) => section.items);
const byId = (sections: AppMenuSection[], id: string): AppMenuItem => {
  const item = itemsOf(sections).find((candidate) => candidate.id === id);
  assert.ok(item, `${id} is on the menu`);
  return item;
};

test('app menu: the desktop shell is told apart from a browser tab by the user agent', () => {
  const electron = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) '
    + 'looma-desk/0.7.5 Chrome/156.0.0.0 Electron/45.4.1 Safari/537.36';
  assert.equal(detectDesktopShell(electron), true);
  assert.equal(detectDesktopShell('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/156.0.0.0 Safari/537.36'), false);
  assert.equal(detectDesktopShell(''), false);
  // "Electron" as a word in another token is not enough; the product token is.
  assert.equal(detectDesktopShell('Mozilla/5.0 MyElectron/1.0'), false);
});

test('app menu: in the desktop shell every old menu-bar action is listed exactly once', () => {
  setLocale('zh');
  const sections = buildAppMenu({ desktop: true, platform: 'other' });
  const actions = windowActionsOf(sections);
  for (const action of DESKTOP_WINDOW_ACTIONS) {
    assert.equal(actions.filter((listed) => listed === action).length, 1, `${action} appears once`);
  }
  // File → Exit is the one item drawn as dangerous.
  assert.equal(byId(sections, 'quit').window, 'quit');
  assert.equal(byId(sections, 'quit').danger, true);
  assert.equal(itemsOf(sections).filter((item) => item.danger).length, 1);
  // The in-app commands a File menu is expected to carry come from the palette.
  assert.deepEqual(
    itemsOf(sections).filter((item) => item.local).map((item) => item.local),
    ['new-conversation', 'new-agent', 'settings', 'refresh', 'about'],
  );
  // Sections follow the old bar: Application (File), View, Window, then About / Exit.
  assert.deepEqual(sections.map((section) => section.title), ['应用', '视图', '窗口', '']);
});

test('app menu: every item does exactly one thing, under an id of its own', () => {
  for (const desktop of [true, false]) {
    const items = itemsOf(buildAppMenu({ desktop, platform: 'other' }));
    assert.equal(new Set(items.map((item) => item.id)).size, items.length, 'ids are unique');
    for (const item of items) {
      assert.equal(Boolean(item.window) !== Boolean(item.local), true, `${item.id} is either a window action or a local one`);
      assert.ok(item.label.length > 0, `${item.id} has a label`);
    }
  }
});

test('app menu: in a browser tab there is no window to act on, so only the in-app items remain', () => {
  setLocale('zh');
  const sections = buildAppMenu({ desktop: false, platform: 'other' });
  assert.deepEqual(windowActionsOf(sections), [], 'no zoom, reload, close or quit without a desktop window');
  assert.deepEqual(
    itemsOf(sections).map((item) => item.local),
    ['new-conversation', 'new-agent', 'settings', 'refresh', 'about'],
  );
  assert.deepEqual(sections.map((section) => section.id), ['app', 'view', 'footer']);
  assert.equal(sections.some((section) => section.id === 'window'), false, 'no empty Window section');
});

test('app menu: labels follow the interface language and exist in both dictionaries', () => {
  const known = new Set(allKeys());
  for (const locale of ['zh', 'en'] as const) {
    setLocale(locale);
    const items = itemsOf(buildAppMenu({ desktop: true, platform: 'other' }));
    for (const item of items) {
      assert.ok(!/^(menu|app|palette)\./.test(item.label), `${locale}: ${item.id} still shows its key (${item.label})`);
    }
  }
  assert.deepEqual(missingKeys('en'), [], 'English defines every menu key');
  // The keys are named by the model rather than inside a t('…') call, so the static
  // scan in tests/i18n.test.ts cannot see them; they are checked here instead.
  for (const key of [
    'menu.title', 'menu.section.app', 'menu.section.view', 'menu.section.window',
    'menu.reload', 'menu.forceReload', 'menu.zoomIn', 'menu.zoomOut', 'menu.zoomReset',
    'menu.fullscreen', 'menu.devtools', 'menu.minimize', 'menu.maximize', 'menu.closeWindow',
    'menu.about', 'menu.quit', 'menu.unavailable',
  ]) {
    assert.ok(known.has(key), `${key} exists`);
  }

  setLocale('zh');
  const zh = itemsOf(buildAppMenu({ desktop: true, platform: 'other' }));
  setLocale('en');
  const en = itemsOf(buildAppMenu({ desktop: true, platform: 'other' }));
  const zhLabels = zh.map((item) => item.label);
  const enLabels = en.map((item) => item.label);
  assert.equal(enLabels.every((label, index) => label !== zhLabels[index]), true, 'every label changes with the language');
  assert.deepEqual(zhLabels, [
    '新建会话', '新建智能体', '设置', '刷新', '重新加载窗口', '强制重新加载', '放大', '缩小',
    '实际大小', '切换全屏', '开发者工具', '最小化', '最大化 / 还原', '关闭窗口', '关于 Looma Desk', '退出 Looma Desk',
  ]);
  assert.deepEqual(enLabels, [
    'New conversation', 'New agent', 'Settings', 'Refresh', 'Reload window', 'Force reload', 'Zoom in', 'Zoom out',
    'Actual size', 'Toggle full screen', 'Developer tools', 'Minimize', 'Maximize / restore', 'Close window',
    'About Looma Desk', 'Quit Looma Desk',
  ]);
  setLocale('zh');
});

test('app menu: shortcut hints name the keys that still work, for this platform', () => {
  setLocale('zh');
  const sections = buildAppMenu({ desktop: true, platform: 'other' });
  assert.equal(byId(sections, 'refresh').shortcut, 'Ctrl+R');
  assert.equal(byId(sections, 'settings').shortcut, 'Ctrl+,');
  assert.equal(byId(sections, 'reload').shortcut, undefined, 'the page reload has no key of its own: Ctrl+R is the data refresh');
  assert.equal(byId(sections, 'force-reload').shortcut, 'Ctrl+Shift+R');
  assert.equal(byId(sections, 'zoom-in').shortcut, 'Ctrl+=');
  assert.equal(byId(sections, 'zoom-out').shortcut, 'Ctrl+-');
  assert.equal(byId(sections, 'zoom-reset').shortcut, 'Ctrl+0');
  assert.equal(byId(sections, 'toggle-fullscreen').shortcut, 'F11');
  assert.equal(byId(sections, 'toggle-devtools').shortcut, 'F12');
  assert.equal(byId(sections, 'minimize').shortcut, 'Ctrl+M');
  assert.equal(byId(sections, 'toggle-maximize').shortcut, undefined, 'as in the old Window menu, Zoom had no key');
  assert.equal(byId(sections, 'close').shortcut, 'Ctrl+W');

  const mac = buildAppMenu({ desktop: true, platform: 'mac' });
  assert.equal(byId(mac, 'refresh').shortcut, '⌘R');
  assert.equal(byId(mac, 'force-reload').shortcut, '⌘⇧R');
});

test('app menu: the store sends one channel, and the confirmation only for quit', async () => {
  const calls: { channel: string; payload: unknown }[] = [];
  const store = new AppStore(async (channel, payload) => {
    calls.push({ channel: String(channel), payload });
    return { ok: true, reason: 'done' };
  });
  assert.deepEqual(await store.desktopWindow('zoom-in'), { ok: true, reason: 'done' });
  assert.deepEqual(await store.desktopWindow('quit', { confirm: true }), { ok: true, reason: 'done' });
  assert.deepEqual(await store.desktopWindow('minimize', { confirm: false }), { ok: true, reason: 'done' });
  assert.deepEqual(calls, [
    { channel: IPC_CHANNELS.desktopWindow, payload: { action: 'zoom-in' } },
    { channel: IPC_CHANNELS.desktopWindow, payload: { action: 'quit', confirm: true } },
    { channel: IPC_CHANNELS.desktopWindow, payload: { action: 'minimize' } },
  ]);
});
