import React from 'react';
import { useSyncExternalStore } from 'react';
import './styles.css';
import { AppStore } from './state/app-store.ts';
import { selectActiveAgentCount, selectSelectedLive } from './state/selectors.ts';
import { resolveInvoker } from './bridge/http-invoker.ts';
import { RosterPanel } from './panels/RosterPanel.tsx';
import { AgentsStorePanel } from './panels/AgentsStorePanel.tsx';
import { GroupPanel } from './panels/GroupPanel.tsx';
import { GroupListCard } from './panels/group/GroupListCard.tsx';
import { SkillsPanel } from './panels/SkillsPanel.tsx';
import { MemoryPanel } from './panels/MemoryPanel.tsx';
import { McpPanel } from './panels/McpPanel.tsx';
import { ToolApprovalPrompt } from './panels/ToolApprovalPrompt.tsx';
import { TasksPanel } from './panels/TasksPanel.tsx';
import { RemotePanel } from './panels/RemotePanel.tsx';
import { UsagePanel } from './panels/UsagePanel.tsx';
import { ModelsPanel } from './panels/ModelsPanel.tsx';
import { SettingsPanel } from './panels/SettingsPanel.tsx';
import { Badge, Button } from './components/primitives.tsx';
import { RailIcon } from './components/icons.tsx';
import { CommandPalette } from './components/CommandPalette.tsx';
import { AppMenu } from './components/AppMenu.tsx';
import { Inspector } from './components/Inspector.tsx';
import { ToastStack } from './components/ToastStack.tsx';
import { formatCost } from './view-model/format.ts';
import { makeToast, pushToast, type Toast } from './view-model/toasts.ts';
import { toastTransition } from './view-model/toast-transition.ts';
import { readBootstrap } from './view-model/bootstrap.ts';
import { t } from './view-model/i18n.ts';
import { paneEntryLoads } from './view-model/pane-navigation.ts';
import { tabBarScrollLeft } from './view-model/tab-scroll.ts';
import { buildAppMenu, detectDesktopShell, type AppMenuItem, type AppMenuSection } from './view-model/app-menu.ts';
import { changeLocale, useLocale } from './view-model/use-locale.ts';
import { browserStorage } from './view-model/browser-storage.ts';
import { matchesChord, detectPlatform, shortcutLabel, type Command } from './view-model/command-palette.ts';
import {
  nextPreference, resolveTheme, readStoredPreference, storePreference,
  type ThemePreference,
} from './view-model/theme.ts';

const PANES = [
  { id: 'conversations', key: '1', group: 'work' },
  { id: 'agents', key: '2', group: 'work' },
  { id: 'tasks', key: '9', group: 'work' },
  { id: 'store', key: '8', group: 'build' },
  { id: 'models', key: '3', group: 'build' },
  { id: 'skills', key: '4', group: 'build' },
  { id: 'mcp', key: '0', group: 'build' },
  { id: 'memory', key: '5', group: 'system' },
  { id: 'remote', key: '6', group: 'system' },
  { id: 'usage', key: '7', group: 'system' },
  { id: 'settings', key: ',', group: 'system' },
] as const;

/** Pane names live in the dictionary so the interface stays in one language. */
function paneLabel(id: (typeof PANES)[number]['id']): string {
  return t(`app.pane.${id}`);
}

type PaneId = (typeof PANES)[number]['id'];

const platform = detectPlatform(typeof navigator !== 'undefined' ? navigator.userAgent : '');
// The app menu lists window actions (zoom, reload, quit) only when there is a window.
const desktopShell = detectDesktopShell(typeof navigator !== 'undefined' ? navigator.userAgent : '');

const store = new AppStore(resolveInvoker());

export function App(): React.ReactElement {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const locale = useLocale();
  const [pane, setPane] = React.useState<PaneId>('conversations');
  const [openPanes, setOpenPanes] = React.useState<PaneId[]>(['conversations']);
  const [sidebarPick, setSidebarPick] = React.useState<string | null>(null);
  const paneRef = React.useRef<PaneId>('conversations');
  const [now, setNow] = React.useState(() => Date.now());
  const [paletteOpen, setPaletteOpen] = React.useState(false);
  const [menuOpen, setMenuOpen] = React.useState(false);
  const menuButtonRef = React.useRef<HTMLButtonElement | null>(null);
  const tabBarRef = React.useRef<HTMLDivElement | null>(null);
  const [toasts, setToasts] = React.useState<Toast[]>([]);
  const [railCollapsed, setRailCollapsed] = React.useState(false);
  const [newConvSignal, setNewConvSignal] = React.useState(0);
  // Conversations get the full width (like ZCode / Muse): the inspector starts
  // closed there and open on other panes. Switching panes resets it; the
  // toggle still works within a pane.
  const [inspectorOpen, setInspectorOpen] = React.useState(false);
  const [theme, setTheme] = React.useState<ThemePreference>(() =>
    readStoredPreference(browserStorage()),
  );
  const [systemDark, setSystemDark] = React.useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false,
  );

  // Keep the active tab visible by scrolling the tab bar sideways — and only
  // the tab bar. scrollIntoView would also scroll every scrollable ancestor
  // (the page body included) on each render, which is how clicking a button
  // in Settings used to jump the page back to the top. See tab-scroll.ts.
  React.useEffect(() => {
    const bar = tabBarRef.current;
    const tab = bar?.querySelector<HTMLElement>('.tab--on');
    if (!bar || !tab) return;
    bar.scrollLeft = tabBarScrollLeft({
      scrollLeft: bar.scrollLeft,
      clientWidth: bar.clientWidth,
      tabLeft: tab.offsetLeft,
      tabWidth: tab.offsetWidth,
    });
  }, [pane, openPanes]);

  const notify = React.useCallback((tone: Toast['tone'], message: string) => {
    setToasts((queue) => pushToast(queue, makeToast(`t-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, tone, message, Date.now())));
  }, []);

  // Apply the theme on change and follow the OS while the preference is `system`.
  React.useEffect(() => {
    // `system` removes the attribute so the CSS media query takes over. Assigning
    // `undefined` to dataset would store the literal string "undefined" instead.
    if (theme === 'system') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.dataset['theme'] = resolveTheme(theme, systemDark);
    storePreference(browserStorage(), theme);
  }, [theme, systemDark]);

  React.useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent): void => setSystemDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // A startup problem (for example a substituted data folder) is reported once,
  // as a toast: it must not block the UI, but it must not be lost either.
  React.useEffect(() => {
    const { startupNotice } = readBootstrap();
    if (startupNotice) notify('warning', startupNotice);
  }, [notify]);

  React.useEffect(() => {
    void store.refresh();
    void store.loadCredentials();
    // One quiet update check after launch, when the person left auto-check on.
    // Failures stay silent; a newer release only lights the status bar.
    void store.autoCheckUpdate();
  }, []);

  React.useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);

  // A destructive tool call waits on the person wherever they are in the app,
  // so pending approvals are polled on every pane, not just the MCP one.
  React.useEffect(() => {
    void store.refreshApprovals();
    const poll = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
        void store.refreshApprovals();
      }
    }, 1_000);
    return () => clearInterval(poll);
  }, []);

  // Triggers run on the host, not in this window: a webhook or a scheduled slot
  // changes their counters with no reply to any click here. Poll only while the
  // Settings pane (the only place the list is shown) is open, and skip hidden windows.
  React.useEffect(() => {
    if (pane !== 'settings') return;
    void store.refreshTriggers();
    const poll = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
        void store.refreshTriggers();
      }
    }, 10_000);
    return () => clearInterval(poll);
  }, [pane]);

  // Returning to the window is the other moment the list may be stale, whatever pane
  // is open: the focus event and the visibility event both cover how people come back.
  React.useEffect(() => {
    const refresh = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void store.refreshTriggers();
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  // All entry paths use this one navigation boundary. Side effects live outside the
  // state updater because React StrictMode may invoke an updater more than once.
  const navigate = React.useCallback((next: PaneId): void => {
    const loads = paneEntryLoads(paneRef.current, next);
    if (loads === null) return;
    paneRef.current = next;
    setPane(next);
    setInspectorOpen(next !== 'conversations');
    setOpenPanes((open) => (open.includes(next) ? open : [...open, next]));
    for (const load of loads) {
      if (load === 'runtime') void store.loadRuntime();
      else if (load === 'catalog') void store.loadCatalog();
      else if (load === 'toolchain') void store.loadToolchain();
      else void store.loadAudit();
    }
  }, []);

  const closeTab = React.useCallback((closing: PaneId): void => {
    setOpenPanes((open) => {
      if (open.length <= 1) return open;
      const rest = open.filter((id) => id !== closing);
      if (paneRef.current === closing) {
        const fallback = rest[rest.length - 1] ?? 'conversations';
        // Defer navigation out of the state updater.
        queueMicrotask(() => navigate(fallback));
      }
      return rest;
    });
  }, [navigate]);

  // The host localizes catalog/runtime text from Accept-Language, so reload the
  // store pane after a language switch to replace text already on screen.
  const switchLocale = React.useCallback((next: 'zh' | 'en'): void => {
    changeLocale(next, browserStorage());
    if (paneRef.current === 'store') void store.loadStore();
  }, []);

  // Surface store errors as toasts instead of a permanent banner. `toastTransition`
  // resets its marker when the value clears, so the same failure returning after a
  // successful refresh notifies again instead of being swallowed as "already shown".
  const lastError = React.useRef<string | null>(null);
  const lastRemoteError = React.useRef<string | null>(null);
  // A completed action reports through the store; surface it as a toast so the
  // result is visible wherever the person is looking.
  const lastNotice = React.useRef<string | null>(null);
  React.useEffect(() => {
    const transition = toastTransition(lastNotice.current, state.notice);
    lastNotice.current = transition.previous;
    if (transition.notify && state.notice) notify('success', state.notice);
  }, [state.notice, notify]);

  React.useEffect(() => {
    const transition = toastTransition(lastError.current, state.error);
    lastError.current = transition.previous;
    if (transition.notify && state.error) notify('error', state.error);
  }, [state.error, notify]);

  React.useEffect(() => {
    const transition = toastTransition(lastRemoteError.current, state.remoteError);
    lastRemoteError.current = transition.previous;
    if (transition.notify && state.remoteError) notify('error', state.remoteError);
  }, [state.remoteError, notify]);

  // Shared by the command palette, the app menu and the Ctrl+R key, so the three
  // cannot drift apart.
  const startNewAgent = React.useCallback((): void => {
    navigate('agents');
    notify('info', t('palette.newAgentHint'));
  }, [navigate, notify]);
  const startNewConversation = React.useCallback((): void => {
    navigate('conversations');
    notify('info', t('palette.newConversationHint'));
  }, [navigate, notify]);
  const refreshAll = React.useCallback((): void => {
    void store.refresh().then(() => notify('success', t('palette.refreshed')));
  }, [notify]);

  const commands = React.useMemo<Command[]>(() => {
    const go: Command[] = PANES.map((p) => ({
      id: `go-${p.id}`,
      title: t('palette.goto', { name: paneLabel(p.id) }),
      keywords: [p.id, 'open', 'pane'],
      shortcut: shortcutLabel({ key: p.key, ctrl: true }, platform),
      group: 'Go' as const,
      run: () => navigate(p.id),
    }));
    const actions: Command[] = [
      {
        id: 'new-agent',
        title: t('palette.newAgent'),
        keywords: ['create', 'hire', 'add'],
        group: 'Agent',
        run: startNewAgent,
      },
      {
        id: 'new-conversation',
        title: t('palette.newConversation'),
        keywords: ['group', 'chat', 'create'],
        group: 'Conversation',
        run: startNewConversation,
      },
      {
        id: 'refresh',
        title: t('palette.refresh'),
        keywords: ['reload', 'sync'],
        shortcut: shortcutLabel({ key: 'r', ctrl: true }, platform),
        group: 'App',
        run: refreshAll,
      },
      {
        id: 'start-remote',
        title: t('palette.enableRemote'),
        keywords: ['phone', 'pair', 'tls'],
        group: 'Remote',
        run: () => { void store.startRemote(); },
      },
      {
        id: 'show-pairing',
        title: t('palette.showPairing'),
        keywords: ['qr', 'phone', 'pair'],
        group: 'Remote',
        run: () => { navigate('remote'); void store.showPairing(); },
      },
      {
        id: 'open-store',
        title: t('palette.openStore'),
        keywords: ['agent', 'install', 'catalog', '商店'],
        group: 'Agent',
        run: () => navigate('store'),
      },
      {
        id: 'add-provider',
        title: t('palette.addProvider'),
        keywords: ['api', 'key', 'openai', 'anthropic'],
        group: 'Model',
        run: () => navigate('models'),
      },
      {
        id: 'toggle-inspector',
        title: t('palette.toggleInspector'),
        keywords: ['panel', 'details', 'side'],
        shortcut: shortcutLabel({ key: 'i', ctrl: true }, platform),
        group: 'App',
        run: () => setInspectorOpen((v) => !v),
      },
      {
        id: 'cycle-theme',
        title: t('palette.cycleTheme'),
        keywords: ['dark', 'light', 'appearance'],
        group: 'App',
        run: () => setTheme((t) => nextPreference(t)),
      },
      {
        id: 'toggle-rail',
        title: t('palette.toggleRail'),
        keywords: ['collapse', 'rail'],
        shortcut: shortcutLabel({ key: 'b', ctrl: true }, platform),
        group: 'App',
        run: () => setRailCollapsed((v) => !v),
      },
    ];
    return [...go, ...actions];
  }, [notify, navigate, locale, startNewAgent, startNewConversation, refreshAll]);

  // The app menu behind the rail's menu button. It is rebuilt when the language
  // changes, like the palette, because its labels come from the same dictionary.
  const appMenu = React.useMemo<AppMenuSection[]>(
    () => buildAppMenu({ desktop: desktopShell, platform }),
    [locale],
  );
  const closeMenu = React.useCallback((): void => setMenuOpen(false), []);
  const runMenuItem = React.useCallback((item: AppMenuItem): void => {
    setMenuOpen(false);
    if (item.window) {
      // Leaving is the one action the host insists on a confirmation for.
      void store.desktopWindow(item.window, { confirm: item.window === 'quit' })
        .then((reply) => { if (!reply.ok) notify('error', t('menu.unavailable')); })
        .catch(() => { notify('error', t('common.actionFailed')); });
      return;
    }
    switch (item.local) {
      case 'new-conversation': startNewConversation(); break;
      case 'new-agent': startNewAgent(); break;
      // "About" is the About / Update card, which lives on the Settings pane.
      case 'settings':
      case 'about': navigate('settings'); break;
      case 'refresh': refreshAll(); break;
    }
  }, [navigate, notify, startNewAgent, startNewConversation, refreshAll]);

  // Global shortcuts: palette, pane switching, refresh, rail.
  React.useEffect(() => {
    function onKey(e: KeyboardEvent): void {
      const target = e.target as HTMLElement | null;
      const typing = target !== null && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);

      if (matchesChord(e, { key: 'k', ctrl: true }, platform)) {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if (matchesChord(e, { key: 'r', ctrl: true }, platform)) {
        e.preventDefault();
        refreshAll();
        return;
      }
      if (matchesChord(e, { key: 'i', ctrl: true }, platform)) {
        e.preventDefault();
        setInspectorOpen((v) => !v);
        return;
      }
      if (matchesChord(e, { key: 'b', ctrl: true }, platform)) {
        e.preventDefault();
        setRailCollapsed((v) => !v);
        return;
      }
      if (e.key === 'Escape') { setPaletteOpen(false); return; }
      // Digit shortcuts only when not typing, so they never eat a message.
      if (!typing && (e.ctrlKey || e.metaKey)) {
        const hit = PANES.find((p) => p.key === e.key);
        if (hit) {
          e.preventDefault();
          navigate(hit.id);
          return;
        }
      }
      // Ctrl+0 is also "actual size", as it was under the old View menu. Outside a
      // text field the pane shortcut above takes it; inside one nothing in the page
      // wants it, so the zoom resets. The desktop shell owns the shortcut keys now
      // (src/shell/window-actions.ts) and leaves this one chord to the page on purpose.
      if (desktopShell && typing && matchesChord(e, { key: '0', ctrl: true }, platform)) {
        e.preventDefault();
        void store.desktopWindow('zoom-reset').catch(() => { notify('error', t('common.actionFailed')); });
        return;
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [notify, navigate, locale, refreshAll]);

  const currentPane = PANES.find((p) => p.id === pane);
  const currentLabel = currentPane ? paneLabel(currentPane.id) : '';
  const agentCount = selectActiveAgentCount(state);


  type SidebarItem = { id: string; label: string; sub?: string; dot?: 'on' | 'off' | 'alert'; onPick: () => void; active: boolean };
  const sidebarItems: SidebarItem[] = (() => {
    const pick = (id: string) => () => setSidebarPick(id);
    switch (pane) {
      case 'conversations':
        return state.groups.map((g) => ({
          id: g.id, label: g.title, sub: `${g.members.length}`,
          active: state.selectedGroupId === g.id,
          onPick: () => { void store.selectGroup(g.id); },
        }));
      case 'agents':
        return state.agents.map((a) => ({
          id: a.id, label: a.displayName, sub: t(`state.${a.state}` as never),
          dot: state.activeAgentIds.includes(a.id) ? 'on' as const : 'off' as const,
          active: sidebarPick === a.id, onPick: pick(a.id),
        }));
      case 'tasks':
        return state.tasks.map((task) => ({
          id: task.id, label: task.title, sub: task.status,
          dot: task.status === 'blocked' ? 'alert' as const : task.status === 'completed' ? 'on' as const : 'off' as const,
          active: sidebarPick === task.id, onPick: pick(task.id),
        }));
      case 'mcp':
        return state.mcpServers.map((srv) => ({
          id: srv.serverId, label: srv.name,
          sub: srv.enabled ? t('common.enabled') : t('common.disabled'),
          dot: srv.enabled ? 'on' as const : 'off' as const,
          active: sidebarPick === srv.serverId, onPick: pick(srv.serverId),
        }));
      case 'skills':
        return state.skills.map((sk) => ({
          id: sk.id, label: sk.frontmatter.name, sub: sk.frontmatter.version,
          dot: sk.enabled ? 'on' as const : 'off' as const,
          active: sidebarPick === sk.id, onPick: pick(sk.id),
        }));
      case 'models':
        return state.providers.map((pr) => ({
          id: pr.id, label: pr.label, sub: pr.protocol,
          dot: pr.local || pr.hasCredential ? 'on' as const : 'off' as const,
          active: sidebarPick === pr.id, onPick: pick(pr.id),
        }));
      default:
        return PANES.map((pp) => ({
          id: pp.id, label: paneLabel(pp.id),
          active: pane === pp.id, onPick: () => navigate(pp.id),
        }));
    }
  })();

  return (
    <div className={`app${railCollapsed ? ' app--rail' : ''}${inspectorOpen ? ' app--inspector' : ''}`}>
      <aside className="rail">
        <div className="rail__brand">
          {/* The menu lives where the native File menu used to be: top left. */}
          <button
            ref={menuButtonRef}
            type="button"
            className={`rail__menu${menuOpen ? ' rail__menu--on' : ''}`}
            onClick={() => setMenuOpen(true)}
            title={t('menu.title')}
            aria-label={t('menu.title')}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
          >
            <span className="rail__mark" aria-hidden="true">
              <RailIcon name="menu" />
            </span>
            {!railCollapsed && <span className="rail__name">{t('app.name')}</span>}
          </button>
        </div>
        <button
          type="button"
          className="conv-new-btn rail__new"
          onClick={() => {
            setRailCollapsed(false);
            navigate('conversations');
            setNewConvSignal((v) => v + 1);
          }}
        >
          + {!railCollapsed && t('groups.new')}
        </button>
        <nav className="rail__nav" aria-label={t('app.mainNav')}>
          {PANES.map((p, index) => (
            <React.Fragment key={p.id}>
              {!railCollapsed && PANES[index - 1]?.group !== p.group && (
                <span className="rail__group">{t(`app.group.${p.group}`)}</span>
              )}
            <button
              type="button"
              className={`rail__item${pane === p.id ? ' rail__item--on' : ''}`}
              onClick={() => navigate(p.id)}
              title={`${paneLabel(p.id)} (${shortcutLabel({ key: p.key, ctrl: true }, platform)})`}
              aria-current={pane === p.id ? 'page' : undefined}
            >
              <RailIcon name={p.id} />
              {!railCollapsed && <span className="rail__label">{paneLabel(p.id)}</span>}
              {!railCollapsed && p.id === 'agents' && agentCount > 0 && (
                <span className="rail__count mono">{agentCount}</span>
              )}
              {p.id === 'mcp' && state.mcpApprovals.length > 0 && (
                <span className="rail__alert mono">{state.mcpApprovals.length}</span>
              )}
            </button>
            </React.Fragment>
          ))}
        </nav>
        {!railCollapsed && (
          <div className="rail__context" aria-label={currentLabel}>
            <div className="sidebar__head">
              <span className="sidebar__title">{currentLabel}</span>
              <span className="sidebar__count mono">{sidebarItems.length}</span>
            </div>
            {pane === 'conversations' ? (
              <div className="rail__convlist">
                <GroupListCard
                  agents={state.agents}
                  groups={state.groups}
                  messagesByGroup={state.messagesByGroup}
                  usageByGroup={state.usageByGroup}
                  hardStops={state.hardStops}
                  selectedGroupId={state.selectedGroupId}
                  now={now}
                  busy={state.roundBusy || state.busy}
                  onSelect={(id) => { void store.selectGroup(id); }}
                  onCreate={(t, ids) => { void store.createGroup(t, ids); }}
                  createSignal={newConvSignal}
                />
              </div>
            ) : (
              <nav className="sidebar__list">
                {sidebarItems.length === 0 && <p className="sidebar__empty">{t('app.sidebarEmpty')}</p>}
                {sidebarItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`sidebar__item${item.active ? ' sidebar__item--on' : ''}`}
                    onClick={item.onPick}
                    title={item.label}
                  >
                    {item.dot && <span className={`sidebar__dot sidebar__dot--${item.dot}`} aria-hidden="true" />}
                    <span className="sidebar__label">{item.label}</span>
                    {item.sub && <span className="sidebar__sub">{item.sub}</span>}
                  </button>
                ))}
              </nav>
            )}
          </div>
        )}
        <div className="rail__foot">
          <button
            type="button"
            className="rail__item"
            onClick={() => setPaletteOpen(true)}
            title={`${t('settings.commandPalette')} (${shortcutLabel({ key: 'k', ctrl: true }, platform)})`}
          >
            <RailIcon name="commands" />
            {!railCollapsed && <span className="rail__label">{t('app.commands')}</span>}
          </button>
          {!railCollapsed && (
            <div className="rail__toggles">
              <div className="theme-toggle" role="group" aria-label={t('theme.group')}>
                <button type="button" aria-pressed={theme === 'system'} onClick={() => setTheme('system')}>{t('theme.auto')}</button>
                <button type="button" aria-pressed={theme === 'dark'} onClick={() => setTheme('dark')}>{t('theme.dark')}</button>
                <button type="button" aria-pressed={theme === 'light'} onClick={() => setTheme('light')}>{t('theme.light')}</button>
              </div>
              <div className="theme-toggle" role="group" aria-label={t('settings.language')}>
                <button type="button" aria-pressed={locale === 'zh'} onClick={() => switchLocale('zh')}>中文</button>
                <button type="button" aria-pressed={locale === 'en'} onClick={() => switchLocale('en')}>EN</button>
              </div>
            </div>
          )}
          <button
            type="button"
            className="rail__item"
            onClick={() => setRailCollapsed((v) => !v)}
            title={t('palette.toggleRail')}
          >
            <RailIcon name="collapse" />
            {!railCollapsed && <span className="rail__label">{t('app.collapse')}</span>}
          </button>
        </div>
      </aside>

      <div className="main">
        <header className="main__head">
          <div className="tabbar" role="tablist" aria-label={t('app.openPanes')} ref={tabBarRef}>
            {openPanes.map((id) => (
              <span
                key={id}
                className={`tab${pane === id ? ' tab--on' : ''}`}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={pane === id}
                  className="tab__main"
                  onClick={() => navigate(id)}
                >
                  <RailIcon name={id} />
                  <span className="tab__label">{paneLabel(id)}</span>
                  {id === 'mcp' && state.mcpApprovals.length > 0 && (
                    <span className="rail__alert mono">{state.mcpApprovals.length}</span>
                  )}
                </button>
                {openPanes.length > 1 && (
                  <button
                    type="button"
                    className="tab__close"
                    aria-label={t('app.closeTab')}
                    title={t('app.closeTab')}
                    onClick={() => closeTab(id)}
                  >
                    ×
                  </button>
                )}
              </span>
            ))}
          </div>
          <div className="main__meta">
            <Badge tone={state.remoteEnabled ? 'active' : 'muted'}>
              {t(state.remoteEnabled ? 'app.remoteOn' : 'app.remoteOff')}
            </Badge>
            <span className="mono main__cost">{formatCost(state.usage.cost)}</span>
            <Button variant="ghost" onClick={() => setInspectorOpen((v) => !v)}>
              {inspectorOpen ? t('app.hidePanel') : t('app.showPanel')}
            </Button>
            <Button variant="ghost" onClick={() => { void store.refresh(); }}>{t('app.refresh')}</Button>
          </div>
        </header>

        <ToolApprovalPrompt
          approvals={state.mcpApprovals}
          agents={state.agents}
          onDecide={(id, decision) => { void store.decideApproval(id, decision); }}
        />
        <main className="main__body">
          {!state.ready ? (
            <p className="hint">{t('app.loading')}</p>
          ) : pane === 'agents' ? (
            <RosterPanel
              agents={state.agents}
              now={now}
              busy={state.busy}
              activeAgentIds={state.activeAgentIds}
              worktrees={state.worktrees}
              worktreeBusy={state.worktreeBusy}
              worktreeError={state.worktreeError}
              changes={{
                peek: state.worktreePeek,
                busy: state.worktreePeekBusy,
                error: state.worktreePeekError,
                onOpen: (id) => { void store.openWorktree(id); },
                onOpenFile: (id, file, staged) => { void store.openWorktreeFile(id, file, staged); },
                onClose: () => store.closeWorktree(),
              }}
              onCreate={(n, p) => { void store.createAgent(n, p); }}
              onUpdate={(id, patch) => store.updateAgent(id, patch)}
              onDuplicate={(id) => store.duplicateAgent(id)}
              onArchive={(id) => store.archiveAgent(id)}
              onRemove={(id) => store.removeAgent(id)}
              onExport={() => store.exportRoster()}
              onImport={(document) => store.importRoster(document)}
              onCreateWorktree={(id, path) => { void store.createWorktree(id, path); }}
              onRemoveWorktree={(id) => { void store.removeWorktree(id); }}
              plugins={state.plugins}
              pluginBindings={state.pluginBindings}
              pluginBusy={state.pluginBusy}
              pluginError={state.pluginError}
              onInstallPlugin={(document) => { void store.installPlugin(document); }}
              onSetPluginEnabled={(id, enabled) => { void store.setPluginEnabled(id, enabled); }}
              onSetPluginSandbox={(id, sandboxed) => { void store.setPluginSandbox(id, sandboxed); }}
              onRemovePlugin={(id) => { void store.removePlugin(id); }}
              onBindPlugin={(agentId, pluginId) => { void store.bindAgentPlugin(agentId, pluginId); }}
            />
          ) : pane === 'store' ? (
            <AgentsStorePanel
              entries={state.catalog}
              busy={state.busy}
              busyId={state.catalogBusyId}
              result={state.catalogResult}
              error={state.catalogError}
              runtimeError={state.runtimeError}
              toolchainError={state.toolchainError}
              onRefresh={() => { void store.loadStore(); }}
              onPlan={(id) => store.catalogPlan(id)}
              onInstall={(id) => { void store.catalogInstall(id); }}
              onUpdate={(id) => { void store.catalogUpdate(id); }}
              onRemove={(id) => { void store.catalogRemove(id); }}
              runtime={state.runtime}
              runtimeBusy={state.runtimeBusy}
              onInstallRuntime={() => { void store.installRuntime(); }}
              toolchain={state.toolchain}
              dirsInput={state.dirsInput}
              toolchainBusy={state.toolchainBusy}
              onSetToolchainDirs={(dirs) => { void store.setToolchainDirs(dirs); }}
              onSetDirsInput={(value) => { store.setDirsInput(value); }}
            />
          ) : pane === 'conversations' ? (
            <GroupPanel
              agents={state.agents}
              groups={state.groups}
              messagesByGroup={state.messagesByGroup}
              usageByGroup={state.usageByGroup}
              hardStops={state.hardStops}
              lastRoundByGroup={state.lastRoundByGroup}
              selectedGroupId={state.selectedGroupId}
              now={now}
              busy={state.roundBusy || state.busy}
              activeAgentIds={state.activeAgentIds}
              live={selectSelectedLive(state)}
              pendingApprovals={state.mcpApprovals.length}
              onSelect={(id) => { void store.selectGroup(id); }}
              onRunRound={(gid, eid, body) => store.runRound(gid, eid, body)}
              onStopRound={(gid) => store.stopRound(gid)}
              onRetryRound={(gid, body) => store.retryRound(gid, body)}
              onUpdateBudget={(gid, patch) => store.updateBudget(gid, patch)}
              onCreate={(t, ids) => { void store.createGroup(t, ids); }}
              onUpdateGroup={(gid, patch) => store.updateGroup(gid, patch)}
              hideList
            />
          ) : pane === 'models' ? (
            <ModelsPanel
              providers={state.providers}
              models={state.models}
              presets={state.presets}
              agents={state.agents}
              bindings={state.bindings}
              busy={state.busy}
              testResult={state.modelTest}
              credentialStatus={state.credentials}
              rateWindows={state.rateWindows}
              rateWindowsAt={state.rateWindowsAt}
              onAddProvider={(i) => store.addProvider(i)}
              onRemoveProvider={(id) => { void store.removeProvider(id); }}
              onAddModel={(pid, m) => store.addModel(pid, m)}
              onAddModels={(pid, models) => store.addModels(pid, models)}
              onRemoveModel={(pid, m) => { void store.removeModel(pid, m); }}
              onSetKey={(ref, secret) => store.setKey(ref, secret)}
              onClearKey={(ref) => { void store.clearKey(ref); }}
              onTest={(pid, m) => { void store.testProvider(pid, m); }}
              onTestDraft={(input) => store.testProviderDraft(input)}
              onBind={(aid, pid, m) => { void store.bindModel(aid, pid, m); }}
              onBindFallback={(aid, pid, m) => { void store.bindFallbackModel(aid, pid, m); }}
              onDiscover={(input) => store.discoverModels(input)}
            />
          ) : pane === 'skills' ? (
            <SkillsPanel
              skills={state.skills}
              bindings={state.skillBindings}
              agents={state.agents}
              groups={state.groups}
              now={now}
              busy={state.busy}
              onInstall={(doc, src) => store.installSkill(doc, src)}
              onBind={(scope, ownerId, id) => store.bindSkill(scope, ownerId, id)}
              onUnbind={(scope, ownerId, id) => store.unbindSkill(scope, ownerId, id)}
              onSetEnabled={(id, enabled) => store.setSkillEnabled(id, enabled)}
              onRemove={(id) => store.removeSkill(id)}
            />
          ) : pane === 'memory' ? (
            <MemoryPanel
              memories={state.memories}
              injections={state.memoryInjections}
              busy={state.memoryBusy}
              error={state.memoryError}
              now={now}
              onWrite={(t, s) => store.writeMemory(t, s)}
              onForget={(id) => { void store.forgetMemory(id); }}
              onEdit={(id, patch) => store.editMemory(id, patch)}
              onClearAll={() => store.clearMemories()}
              onExport={() => store.exportMemories()}
            />
          ) : pane === 'mcp' ? (
            <McpPanel
              servers={state.mcpServers}
              agents={state.agents}
              audit={state.mcpAudit}
              busy={state.mcpBusy}
              error={state.mcpError}
              tools={state.mcpTools}
              callResult={state.mcpCallResult}
              onInstall={(document) => store.installMcpServer(document)}
              onSetEnabled={(id, enabled) => { void store.setMcpEnabled(id, enabled); }}
              onSetSandbox={(id, sandboxed) => { void store.setMcpSandbox(id, sandboxed); }}
              onRemove={(id) => { void store.removeMcpServer(id); }}
              onLoadTools={(id) => store.loadMcpTools(id)}
              onProbe={(document) => store.probeMcpNode(document)}
              onCall={(id, tool, args) => { void store.callMcpTool(id, tool, args); }}
              onSetAgentTools={(id, tools) => { void store.updateAgent(id, { tools }); }}
            />
          ) : pane === 'tasks' ? (
            <TasksPanel
              groups={state.groups}
              agents={state.agents}
              tasks={state.tasks}
              dispatches={state.taskDispatches}
              busy={state.taskBusy}
              error={state.taskError}
              now={now}
              onCreate={(input) => store.createTask(input)}
              onUpdate={(taskId, patch) => store.updateTask(taskId, patch)}
              onRemove={(taskId) => { void store.removeTask(taskId); }}
              onDispatch={(taskId, agentId) => store.dispatchTask(taskId, agentId)}
              onRun={(taskId) => store.runTask(taskId)}
              onComplete={(taskId, dispatchId, note) => store.completeTask(taskId, dispatchId, note)}
              onBlock={(taskId, reason) => store.blockTask(taskId, reason)}
              onUnblock={(taskId) => store.unblockTask(taskId)}
              onLoadDispatches={(taskId) => store.loadTaskDispatches(taskId)}
            />
          ) : pane === 'remote' ? (
            <RemotePanel
              enabled={state.remoteEnabled}
              devices={state.devices}
              audit={state.audit}
              now={now}
              onRevoke={(id) => { void store.revokeDevice(id); }}
              onGrant={(id) => { void store.grantSend(id); }}
              pairing={state.pairing}
              error={state.remoteError}
              onStartRemote={() => { void store.startRemote(); }}
              onStartPairing={() => { void store.showPairing(); }}
            />
          ) : pane === 'settings' ? (
            <SettingsPanel
              state={state}
              now={now}
              onNotify={notify}
              onExport={() => store.exportData()}
              onCreateTrigger={(input) => store.createTrigger(input)}
              onSetTriggerEnabled={(triggerId, enabled) => store.setTriggerEnabled(triggerId, enabled)}
              onRemoveTrigger={(triggerId) => store.removeTrigger(triggerId)}
              onRunTrigger={(triggerId) => store.runTrigger(triggerId)}
              onCheckUpdate={() => { void store.checkUpdate(); }}
              onDownloadUpdate={() => { void store.downloadUpdate(); }}
              onInstallUpdate={() => { void store.installUpdate(); }}
              onSetAutoCheck={(enabled) => { void store.setAutoCheck(enabled); }}
            />
          ) : (
            <UsagePanel usage={state.usage} byGroup={state.usageByGroup} groups={state.groups} />
          )}
        </main>
        <footer className="statusbar">
          <span className="statusbar__item mono">{formatCost(state.usage.cost)}</span>
          <span className="statusbar__item">
            {t(state.remoteEnabled ? 'app.remoteOn' : 'app.remoteOff')}
          </span>
          {agentCount > 0 && (
            <span className="statusbar__item">{t('app.statusAgents', { n: agentCount })}</span>
          )}
          {state.mcpApprovals.length > 0 && (
            <button
              type="button"
              className="statusbar__item statusbar__item--alert"
              onClick={() => navigate('mcp')}
            >
              {t('app.statusApprovals', { n: state.mcpApprovals.length })}
            </button>
          )}
          {state.update?.latest && state.update.phase !== 'up-to-date' && (
            <button
              type="button"
              className="statusbar__item statusbar__item--alert"
              onClick={() => navigate('settings')}
            >
              {t('update.statusAvailable', { version: state.update.latest.version })}
            </button>
          )}
          <span className="statusbar__spacer" />
          <span className="statusbar__item mono">{currentLabel}</span>
        </footer>
      </div>

      {inspectorOpen && <Inspector state={state} now={now} onClose={() => setInspectorOpen(false)} />}

      <CommandPalette open={paletteOpen} commands={commands} onClose={() => setPaletteOpen(false)} />
      <AppMenu
        open={menuOpen}
        sections={appMenu}
        anchorRef={menuButtonRef}
        onClose={closeMenu}
        onRun={runMenuItem}
      />
      <ToastStack toasts={toasts} onChange={setToasts} />
    </div>
  );
}

export { store };
