import React from 'react';
import { useSyncExternalStore } from 'react';
import { AppStore } from './state/app-store.ts';
import { resolveInvoker } from './bridge/http-invoker.ts';
import { RosterPanel } from './panels/RosterPanel.tsx';
import { AgentsStorePanel } from './panels/AgentsStorePanel.tsx';
import { GroupPanel } from './panels/GroupPanel.tsx';
import { SkillsPanel } from './panels/SkillsPanel.tsx';
import { MemoryPanel } from './panels/MemoryPanel.tsx';
import { RemotePanel } from './panels/RemotePanel.tsx';
import { UsagePanel } from './panels/UsagePanel.tsx';
import { ModelsPanel } from './panels/ModelsPanel.tsx';
import { SettingsPanel } from './panels/SettingsPanel.tsx';
import { Badge, Button } from './components/primitives.tsx';
import { CommandPalette } from './components/CommandPalette.tsx';
import { Inspector } from './components/Inspector.tsx';
import { ToastStack } from './components/ToastStack.tsx';
import { formatCost } from './view-model/format.ts';
import { makeToast, pushToast, type Toast } from './view-model/toasts.ts';
import { readBootstrap } from './view-model/bootstrap.ts';
import { t } from './view-model/i18n.ts';
import { matchesChord, detectPlatform, shortcutLabel, type Command } from './view-model/command-palette.ts';
import {
  nextPreference, resolveTheme, readStoredPreference, storePreference,
  type ThemePreference,
} from './view-model/theme.ts';

const PANES = [
  { id: 'conversations', key: '1' },
  { id: 'agents', key: '2' },
  { id: 'store', key: '8' },
  { id: 'models', key: '3' },
  { id: 'skills', key: '4' },
  { id: 'memory', key: '5' },
  { id: 'remote', key: '6' },
  { id: 'usage', key: '7' },
  { id: 'settings', key: ',' },
] as const;

/** Pane names live in the dictionary so the interface stays in one language. */
function paneLabel(id: (typeof PANES)[number]['id']): string {
  return t(`app.pane.${id}`);
}

type PaneId = (typeof PANES)[number]['id'];

const platform = detectPlatform(typeof navigator !== 'undefined' ? navigator.userAgent : '');

const store = new AppStore(resolveInvoker());

export function App(): React.ReactElement {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [pane, setPane] = React.useState<PaneId>('conversations');
  const [now, setNow] = React.useState(() => Date.now());
  const [paletteOpen, setPaletteOpen] = React.useState(false);
  const [toasts, setToasts] = React.useState<Toast[]>([]);
  const [railCollapsed, setRailCollapsed] = React.useState(false);
  const [inspectorOpen, setInspectorOpen] = React.useState(true);
  const [theme, setTheme] = React.useState<ThemePreference>(() =>
    typeof window === 'undefined' ? 'system' : readStoredPreference(window.localStorage),
  );
  const [systemDark, setSystemDark] = React.useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false,
  );

  const notify = React.useCallback((tone: Toast['tone'], message: string) => {
    setToasts((queue) => pushToast(queue, makeToast(`t-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, tone, message, Date.now())));
  }, []);

  // Apply the theme on change and follow the OS while the preference is `system`.
  React.useEffect(() => {
    const resolved = resolveTheme(theme, systemDark);
    document.documentElement.dataset['theme'] = theme === 'system' ? undefined as unknown as string : resolved;
    storePreference(window.localStorage, theme);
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
    void store.loadToolchain();
    void store.loadCredentials();
  }, []);

  React.useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);

  React.useEffect(() => {
    if (pane === 'remote') void store.loadAudit();
  }, [pane]);

  // Surface store errors as toasts instead of a permanent banner.
  const lastError = React.useRef<string | null>(null);
  // A completed action reports through the store; surface it as a toast so the
  // result is visible wherever the person is looking.
  const lastNotice = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (state.notice && state.notice !== lastNotice.current) {
      lastNotice.current = state.notice;
      notify('success', state.notice);
    }
  }, [state.notice, notify]);

  React.useEffect(() => {
    if (state.error && state.error !== lastError.current) {
      lastError.current = state.error;
      notify('error', state.error);
    }
  }, [state.error, notify]);

  const commands = React.useMemo<Command[]>(() => {
    const go: Command[] = PANES.map((p) => ({
      id: `go-${p.id}`,
      title: t('palette.goto', { name: paneLabel(p.id) }),
      keywords: [p.id, 'open', 'pane'],
      shortcut: shortcutLabel({ key: p.key, ctrl: true }, platform),
      group: 'Go' as const,
      run: () => {
        setPane(p.id);
        if (p.id === 'remote') void store.loadAudit();
      },
    }));
    const actions: Command[] = [
      {
        id: 'new-agent',
        title: 'New agent',
        keywords: ['create', 'hire', 'add'],
        group: 'Agent',
        run: () => { setPane('agents'); notify('info', t('palette.newAgentHint')); },
      },
      {
        id: 'new-conversation',
        title: 'New conversation',
        keywords: ['group', 'chat', 'create'],
        group: 'Conversation',
        run: () => { setPane('conversations'); notify('info', t('palette.newConversationHint')); },
      },
      {
        id: 'refresh',
        title: 'Refresh everything',
        keywords: ['reload', 'sync'],
        shortcut: shortcutLabel({ key: 'r', ctrl: true }, platform),
        group: 'App',
        run: () => { void store.refresh().then(() => notify('success', t('palette.refreshed'))); },
      },
      {
        id: 'start-remote',
        title: 'Enable remote access',
        keywords: ['phone', 'pair', 'tls'],
        group: 'Remote',
        run: () => { void store.startRemote(); },
      },
      {
        id: 'show-pairing',
        title: 'Show pairing code',
        keywords: ['qr', 'phone', 'pair'],
        group: 'Remote',
        run: () => { setPane('remote'); void store.showPairing(); },
      },
      {
        id: 'open-store',
        title: t('palette.openStore'),
        keywords: ['agent', 'install', 'catalog', '商店'],
        group: 'Agent',
        run: () => { setPane('store'); void store.loadCatalog(); },
      },
      {
        id: 'add-provider',
        title: 'Add a model provider',
        keywords: ['api', 'key', 'openai', 'anthropic'],
        group: 'Model',
        run: () => setPane('models'),
      },
      {
        id: 'toggle-inspector',
        title: 'Toggle inspector',
        keywords: ['panel', 'details', 'side'],
        shortcut: shortcutLabel({ key: 'i', ctrl: true }, platform),
        group: 'App',
        run: () => setInspectorOpen((v) => !v),
      },
      {
        id: 'cycle-theme',
        title: 'Cycle theme',
        keywords: ['dark', 'light', 'appearance'],
        group: 'App',
        run: () => setTheme((t) => nextPreference(t)),
      },
      {
        id: 'toggle-rail',
        title: 'Toggle sidebar',
        keywords: ['collapse', 'rail'],
        shortcut: shortcutLabel({ key: 'b', ctrl: true }, platform),
        group: 'App',
        run: () => setRailCollapsed((v) => !v),
      },
    ];
    return [...go, ...actions];
  }, [notify]);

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
        void store.refresh().then(() => notify('success', t('palette.refreshed')));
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
          setPane(hit.id);
        }
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [notify]);

  const currentPane = PANES.find((p) => p.id === pane);
  const currentLabel = currentPane ? paneLabel(currentPane.id) : '';
  const agentCount = state.agents.filter((a) => a.state !== 'archived').length;

  return (
    <div className={`app${railCollapsed ? ' app--rail' : ''}${inspectorOpen ? ' app--inspector' : ''}`}>
      <aside className="rail">
        <div className="rail__brand">
          <span className="rail__mark" aria-hidden="true" />
          {!railCollapsed && <span className="rail__name">{t('app.name')}</span>}
        </div>
        <nav className="rail__nav" aria-label="Main">
          {PANES.map((p) => (
            <button
              key={p.id}
              type="button"
              className={`rail__item${pane === p.id ? ' rail__item--on' : ''}`}
              onClick={() => { setPane(p.id); if (p.id === 'remote') void store.loadAudit(); }}
              title={`${paneLabel(p.id)} (${shortcutLabel({ key: p.key, ctrl: true }, platform)})`}
              aria-current={pane === p.id ? 'page' : undefined}
            >
              <span className="rail__dot" aria-hidden="true" />
              {!railCollapsed && <span className="rail__label">{paneLabel(p.id)}</span>}
              {!railCollapsed && p.id === 'agents' && agentCount > 0 && (
                <span className="rail__count mono">{agentCount}</span>
              )}
            </button>
          ))}
        </nav>
        <div className="rail__foot">
          <button
            type="button"
            className="rail__item"
            onClick={() => setPaletteOpen(true)}
            title={`Command palette (${shortcutLabel({ key: 'k', ctrl: true }, platform)})`}
          >
            <span className="rail__dot" aria-hidden="true" />
            {!railCollapsed && <span className="rail__label">{t('app.commands')}</span>}
          </button>
          <button
            type="button"
            className="rail__item"
            onClick={() => setRailCollapsed((v) => !v)}
            title={t('palette.toggleRail')}
          >
            <span className="rail__dot" aria-hidden="true" />
            {!railCollapsed && <span className="rail__label">{t('app.collapse')}</span>}
          </button>
        </div>
      </aside>

      <div className="main">
        <header className="main__head">
          <h1 className="main__title">{currentLabel}</h1>
          <div className="main__meta">
            <Badge tone={state.remoteEnabled ? 'active' : 'muted'}>
              remote {state.remoteEnabled ? 'on' : 'off'}
            </Badge>
            <span className="mono main__cost">{formatCost(state.usage.cost)}</span>
            <div className="theme-toggle" role="group" aria-label={t('theme.group')}>
              <button type="button" aria-pressed={theme === 'system'} onClick={() => setTheme('system')}>{t('theme.auto')}</button>
              <button type="button" aria-pressed={theme === 'dark'} onClick={() => setTheme('dark')}>{t('theme.dark')}</button>
              <button type="button" aria-pressed={theme === 'light'} onClick={() => setTheme('light')}>{t('theme.light')}</button>
            </div>
            <Button variant="ghost" onClick={() => setInspectorOpen((v) => !v)}>
              {inspectorOpen ? t('app.hidePanel') : t('app.showPanel')}
            </Button>
            <Button variant="ghost" onClick={() => { void store.refresh(); }}>{t('app.refresh')}</Button>
          </div>
        </header>

        <main className="main__body">
          {!state.ready ? (
            <p className="hint">{t('app.loading')}</p>
          ) : pane === 'agents' ? (
            <RosterPanel
              agents={state.agents}
              now={now}
              busy={state.busy}
              onCreate={(n, p) => { void store.createAgent(n, p); }}
            />
          ) : pane === 'store' ? (
            <AgentsStorePanel
              entries={state.catalog}
              busy={state.busy}
              busyId={state.catalogBusyId}
              result={state.catalogResult}
              error={state.catalogError}
              onRefresh={() => { void store.loadCatalog(); }}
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
              busy={state.busy}
              onSelect={(id) => { void store.selectGroup(id); }}
              onRunRound={(gid, eid, body) => store.runRound(gid, eid, body)}
              onStopRound={(gid) => store.stopRound(gid)}
              onRetryRound={(gid, body) => store.retryRound(gid, body)}
              onUpdateBudget={(gid, patch) => store.updateBudget(gid, patch)}
              onCreate={(t, ids) => { void store.createGroup(t, ids); }}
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
              onAddProvider={(i) => { void store.addProvider(i); }}
              onRemoveProvider={(id) => { void store.removeProvider(id); }}
              onAddModel={(pid, m) => { void store.addModel(pid, m); }}
              onRemoveModel={(pid, m) => { void store.removeModel(pid, m); }}
              onSetKey={(ref, secret) => { void store.setKey(ref, secret); }}
              onClearKey={(ref) => { void store.clearKey(ref); }}
              onTest={(pid, m) => { void store.testProvider(pid, m); }}
              onBind={(aid, pid, m) => { void store.bindModel(aid, pid, m); }}
            />
          ) : pane === 'skills' ? (
            <SkillsPanel
              skills={state.skills}
              now={now}
              busy={state.busy}
              onInstall={(doc, src) => { void store.installSkill(doc, src); }}
            />
          ) : pane === 'memory' ? (
            <MemoryPanel
              memories={state.memories}
              now={now}
              onWrite={(t, s) => { void store.writeMemory(t, s); }}
              onForget={(id) => { void store.forgetMemory(id); }}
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
              onStartRemote={() => { void store.startRemote(); }}
              onStartPairing={() => { void store.showPairing(); }}
            />
          ) : pane === 'settings' ? (
            <SettingsPanel state={state} onNotify={notify} onExport={() => store.exportData()} />
          ) : (
            <UsagePanel usage={state.usage} byGroup={state.usageByGroup} groups={state.groups} />
          )}
        </main>
      </div>

      {inspectorOpen && <Inspector state={state} now={now} onClose={() => setInspectorOpen(false)} />}

      <CommandPalette open={paletteOpen} commands={commands} onClose={() => setPaletteOpen(false)} />
      <ToastStack toasts={toasts} onChange={setToasts} />
    </div>
  );
}

export { store };