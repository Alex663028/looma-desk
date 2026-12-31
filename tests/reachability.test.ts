import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { IPC_CHANNELS, type ToolchainStatus } from '../src/contracts/ipc.ts';
import { AppStore } from '../src/renderer/state/app-store.ts';
import { browserStorage } from '../src/renderer/view-model/browser-storage.ts';
import {
  buildDiagnostics,
  copyDiagnostics,
  redactDiagnosticText,
  type DiagnosticsInput,
} from '../src/renderer/view-model/diagnostics.ts';
import {
  getLocale,
  LOCALE_STORAGE_KEY,
  setLocale,
  subscribeLocale,
  t,
  type Locale,
} from '../src/renderer/view-model/i18n.ts';
import { paneEntryLoads, paneLoads } from '../src/renderer/view-model/pane-navigation.ts';
import { changeLocale, initializeLocale } from '../src/renderer/view-model/use-locale.ts';
import type { CatalogEntry } from '../src/renderer/view-model/catalog-view.ts';

const GLOBAL_KEYS = ['window', 'document'] as const;
type GlobalKey = (typeof GLOBAL_KEYS)[number];

let previousLocale: Locale;
let previousGlobals: Partial<Record<GlobalKey, PropertyDescriptor | undefined>>;

beforeEach(() => {
  previousLocale = getLocale();
  setLocale('zh');
  previousGlobals = {};
  for (const key of GLOBAL_KEYS) {
    previousGlobals[key] = Object.getOwnPropertyDescriptor(globalThis, key);
  }
});

afterEach(() => {
  setLocale(previousLocale);
  for (const key of GLOBAL_KEYS) {
    const descriptor = previousGlobals[key];
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function installWindow(value: unknown): void {
  assert.equal(Reflect.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value,
  }), true);
}

function installDocument(): { lang: string } {
  const documentElement = { lang: '' };
  assert.equal(Reflect.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: { documentElement },
  }), true);
  return documentElement;
}

test('pane navigation: only Store and Remote request pane data', () => {
  assert.deepEqual(paneLoads('store'), ['runtime', 'catalog', 'toolchain']);
  assert.deepEqual(paneLoads('remote'), ['audit']);
  for (const pane of ['conversations', 'agents', 'tasks', 'models', 'skills', 'memory', 'mcp', 'usage', 'settings', 'unknown', '']) {
    assert.deepEqual(paneLoads(pane), [], pane);
  }
});

test('pane navigation: reselecting the current pane cannot repeat its entry reads', () => {
  assert.equal(paneEntryLoads('store', 'store'), null);
  assert.equal(paneEntryLoads('remote', 'remote'), null);
  assert.deepEqual(paneEntryLoads('store', 'remote'), ['audit']);
  assert.deepEqual(paneEntryLoads('remote', 'store'), ['runtime', 'catalog', 'toolchain']);
  assert.deepEqual(paneEntryLoads('store', 'settings'), [], 'a pane without entry data still changes');
});

test('desktop wiring: rail, keyboard and palette all cross the central navigation boundary', () => {
  const app = readFileSync(fileURLToPath(new URL('../src/renderer/App.tsx', import.meta.url)), 'utf8');
  assert.match(app, /onClick=\{\(\) => navigate\(p\.id\)\}/, 'rail');
  assert.match(app, /navigate\(hit\.id\)/, 'keyboard pane shortcut');
  assert.match(app, /run: \(\) => navigate\(p\.id\)/, 'command palette');
  assert.equal(/\bsetPane\(/g.test(app.replace(/setPane\(next\)/g, '')), false, 'no pane writer may bypass navigate()');

  const navigate = app.match(/const navigate = React\.useCallback\([\s\S]*?\n  \}, \[\]\);/)?.[0] ?? '';
  assert.match(navigate, /paneEntryLoads\(paneRef\.current, next\)/, 'the ref guard decides whether to load');
  assert.match(
    navigate,
    new RegExp('setPane\\(next\\);\\n    setInspectorOpen\\(next !== ' + "'conversations'" + '\\);\\n'
      + '    setOpenPanes\\(\\(open\\) => \\(open\\.includes\\(next\\) \\? open : \\[\\.\\.\\.open, next\\]\\)\\);\\n    for \\(const load of loads\\)'),
    'effects run after the render update, outside an updater',
  );
  assert.doesNotMatch(app, /setPane\(\([^)]*\)\s*=>/, 'StrictMode cannot replay load side effects from an updater');
});

test('triggers: next run uses the forward-time formatter and the list refreshes without a click', () => {
  const card = readFileSync(fileURLToPath(new URL('../src/renderer/panels/TriggersCard.tsx', import.meta.url)), 'utf8');
  assert.match(card, /formatUntil\(trigger\.nextRunAt, now\)/, 'a future slot must not be rendered as past tense');
  assert.doesNotMatch(card, /formatRelativeTime\(trigger\.nextRunAt/);
  const app = readFileSync(fileURLToPath(new URL('../src/renderer/App.tsx', import.meta.url)), 'utf8');
  assert.match(app, /store\.refreshTriggers\(\)/, 'triggers refresh on focus and while Settings is open');
  assert.match(app, /addEventListener\('focus'/, 'returning to the window refreshes triggers');
  assert.match(app, /addEventListener\('visibilitychange'/, 'showing the window refreshes triggers');
  assert.match(app, /pane !== 'settings'/, 'polling is limited to the pane that shows triggers');
});

const catalogEntry: CatalogEntry = {
  id: 'claude-code',
  name: 'Claude Code',
  publisher: 'Anthropic',
  description: 'Coding agent',
  kind: 'npm',
  binary: 'claude',
  license: 'MIT',
  homepage: null,
  verified: true,
  state: 'not-installed',
  installedVersion: null,
  latestVersion: '1.0.0',
  detail: '',
  warning: null,
};

const runtimeStatus = {
  kind: 'node',
  version: 'v24.0.0',
  path: 'C:\\runtime\\node.exe',
  detail: 'ready',
  latestLts: 'v24.0.0',
};

const toolchainStatus: ToolchainStatus = {
  dirs: ['C:\\node'],
  managerId: 'npm',
  managerLabel: 'npm',
  node: 'C:\\node\\node.exe',
  nodeVersion: 'v24.0.0',
  npm: 'C:\\node\\npm.cmd',
  npmVersion: '11.0.0',
  reason: null,
};

const storeFailures = [
  { label: 'runtime status', channel: IPC_CHANNELS.runtimeStatus },
  { label: 'agent catalog list', channel: IPC_CHANNELS.agentCatalogList },
  { label: 'toolchain status', channel: IPC_CHANNELS.toolchainStatus },
] as const;

for (const failure of storeFailures) {
  test(`store: loadStore invokes every source when ${failure.label} fails`, async () => {
    const calls: Array<{ channel: string; payload: unknown }> = [];
    const store = new AppStore(async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === failure.channel) throw new Error(`${failure.label} unavailable`);
      if (channel === IPC_CHANNELS.runtimeStatus) return runtimeStatus;
      if (channel === IPC_CHANNELS.agentCatalogList) return { entries: [catalogEntry] };
      if (channel === IPC_CHANNELS.toolchainStatus) return toolchainStatus;
      throw new Error(`unexpected channel: ${channel}`);
    });

    await store.loadStore();

    assert.deepEqual(calls.map((call) => call.channel), [
      IPC_CHANNELS.runtimeStatus,
      IPC_CHANNELS.agentCatalogList,
      IPC_CHANNELS.toolchainStatus,
      // A successful catalog list backfills roster agents, so the roster is
      // re-read; a failed list creates nothing and skips the re-read.
      ...(failure.channel === IPC_CHANNELS.agentCatalogList
        ? []
        : [IPC_CHANNELS.agentList, IPC_CHANNELS.agentBindings]),
    ]);
    assert.ok(calls.every((call) => call.payload === undefined));
    assert.equal(store.state.busy, false);

    assert.equal(
      store.state.runtimeError,
      failure.channel === IPC_CHANNELS.runtimeStatus ? `${failure.label} unavailable` : null,
    );
    assert.deepEqual(
      store.state.runtime,
      failure.channel === IPC_CHANNELS.runtimeStatus ? null : runtimeStatus,
    );

    assert.equal(
      store.state.catalogError,
      failure.channel === IPC_CHANNELS.agentCatalogList ? `${failure.label} unavailable` : null,
    );
    assert.deepEqual(
      store.state.catalog,
      failure.channel === IPC_CHANNELS.agentCatalogList ? [] : [catalogEntry],
    );

    assert.equal(
      store.state.toolchainError,
      failure.channel === IPC_CHANNELS.toolchainStatus ? `${failure.label} unavailable` : null,
    );
    assert.deepEqual(
      store.state.toolchain,
      failure.channel === IPC_CHANNELS.toolchainStatus ? null : toolchainStatus,
    );
    assert.equal(
      store.state.dirsInput,
      failure.channel === IPC_CHANNELS.toolchainStatus ? '' : 'C:\\node',
    );
  });
}

function diagnosticInput(): DiagnosticsInput {
  return {
    ready: true,
    locale: 'zh',
    platform: 'win32',
    counts: {
      agents: 2,
      groups: 3,
      messages: 4,
      memories: 5,
      skills: 6,
      providers: 7,
      models: 8,
      devices: 9,
      auditRecords: 10,
    },
    remoteEnabled: true,
    credentialStorage: 'persistent',
    errors: {
      last: 'request https://alice:url-password@example.com/private?token=url-secret#fragment',
      remote: null,
      catalog: '',
      runtime: 'api_key=runtime-secret',
      toolchain: null,
    },
  };
}

test('diagnostics: the report is an allow-list with non-empty redacted errors', () => {
  const now = new Date('2026-01-02T03:04:05.000Z');
  const input = {
    ...diagnosticInput(),
    pairing: { code: 'PAIRING-SECRET', url: 'https://pair.example/PAIRING-SECRET' },
    providers: [{ baseUrl: 'https://provider-user:provider-pass@provider.example/private' }],
    apiKey: 'API-KEY-SECRET',
  };

  const json = buildDiagnostics(input, now);
  const report: unknown = JSON.parse(json);

  assert.deepEqual(report, {
    kind: 'looma-desk-diagnostics',
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    app: { ready: true, locale: 'zh', platform: 'win32' },
    counts: input.counts,
    remote: { enabled: true, credentialStorage: 'persistent' },
    errors: {
      last: 'request https://example.com/[redacted path]',
      runtime: 'api_key=[redacted]',
    },
    note: t('settings.diagnosticsNote'),
  });
  for (const secret of [
    'PAIRING-SECRET',
    'API-KEY-SECRET',
    'provider-pass',
    'url-password',
    'url-secret',
    'fragment',
    'runtime-secret',
  ]) {
    assert.equal(json.includes(secret), false, secret);
  }
});

interface RedactionCase {
  name: string;
  input: string;
  expected: string;
}

const redactionCases: RedactionCase[] = [
  {
    name: 'URL user-info, path, query and fragment',
    input: 'failed https://alice:password@example.com:8443/private/path?api_key=url-secret#fragment',
    expected: 'failed https://example.com:8443/[redacted path]',
  },
  {
    name: 'a standalone bearer credential',
    input: 'credential Bearer abc.def_ghi-123',
    expected: 'credential Bearer [redacted]',
  },
  {
    name: 'an authorization bearer credential',
    input: 'Authorization: Bearer abc.def_ghi-123',
    expected: 'Authorization: [redacted]',
  },
  {
    name: 'a labelled API key',
    input: 'api_key=super-secret',
    expected: 'api_key=[redacted]',
  },
  {
    name: 'a quoted labelled password',
    input: 'password = "hunter2"',
    expected: 'password = "[redacted]"',
  },
  {
    name: 'a labelled pairing code',
    input: 'pairing code: ABCD-1234',
    expected: 'pairing code: [redacted]',
  },
  {
    name: 'a private key block',
    input: '-----BEGIN PRIVATE KEY-----\nsecret-key-material\n-----END PRIVATE KEY-----',
    expected: '[redacted private key]',
  },
  {
    name: 'a file URL',
    input: 'failed at file:///home/alice/private/secret.txt',
    expected: 'failed at file://[redacted path]',
  },
  {
    name: 'a UNC path',
    input: 'failed at \\\\server\\share\\folder\\secret.txt',
    expected: 'failed at [redacted path]',
  },
  {
    name: 'a Windows drive path',
    input: 'failed at C:\\private\\secret.txt',
    expected: 'failed at [redacted path]',
  },
  {
    name: 'a Windows drive path with spaces',
    input: 'failed at C:\\Program Files\\Looma\\secret.txt',
    expected: 'failed at [redacted path]',
  },
  {
    name: 'a quoted Windows drive path with spaces',
    input: 'failed at "D:\\Program Files\\Looma\\secret.txt"',
    expected: 'failed at "[redacted path]"',
  },
  {
    name: 'a POSIX home path',
    input: 'failed at /home/alice/.ssh/id_rsa',
    expected: 'failed at [redacted path]',
  },
  {
    name: 'a POSIX Users path',
    input: 'failed at /Users/alice/private/secret.txt',
    expected: 'failed at [redacted path]',
  },
  {
    name: 'a POSIX system path',
    input: 'failed at /var/log/looma/secret.log',
    expected: 'failed at [redacted path]',
  },
  {
    name: 'a tilde path',
    input: 'failed at ~/private/secret.txt',
    expected: 'failed at [redacted path]',
  },
  {
    name: 'a malformed URL',
    input: 'failed at https://[bad',
    expected: 'failed at [redacted url]',
  },
  {
    name: 'a URL with no host',
    input: 'failed at http://',
    expected: 'failed at http://',
  },
  {
    name: 'trailing punctuation in ordinary text',
    input: 'Connection failed (EACCES); retry.',
    expected: 'Connection failed (EACCES); retry.',
  },
  {
    name: 'trailing punctuation after a URL',
    input: 'See https://example.com/private?token=secret).',
    expected: 'See https://example.com/[redacted path]).',
  },
];

for (const redaction of redactionCases) {
  test(`diagnostics: redacts ${redaction.name}`, () => {
    assert.equal(redactDiagnosticText(redaction.input), redaction.expected);
  });
}

test('diagnostics: clipboard rejection propagates to the caller', async () => {
  const failure = new Error('clipboard denied');
  let writes = 0;
  const clipboard: Pick<Clipboard, 'writeText'> = {
    writeText: async () => {
      writes += 1;
      throw failure;
    },
  };

  await assert.rejects(
    copyDiagnostics(diagnosticInput(), clipboard),
    (error: unknown) => error === failure,
  );
  assert.equal(writes, 1);
});

test('browser storage: no window means no storage', () => {
  Reflect.deleteProperty(globalThis, 'window');
  assert.equal(browserStorage(), null);
});

test('browser storage: a throwing localStorage getter means no storage', () => {
  const blockedWindow = {};
  Object.defineProperty(blockedWindow, 'localStorage', {
    configurable: true,
    get() {
      throw new Error('storage blocked');
    },
  });
  installWindow(blockedWindow);

  assert.equal(browserStorage(), null);
});

test('locale: initialization reads storage and applies the document language', () => {
  const documentElement = installDocument();
  const reads: string[] = [];
  const storage = {
    getItem(key: string): string | null {
      reads.push(key);
      return 'en';
    },
  };

  assert.equal(initializeLocale(storage), 'en');
  assert.deepEqual(reads, [LOCALE_STORAGE_KEY]);
  assert.equal(getLocale(), 'en');
  assert.equal(documentElement.lang, 'en');
});

test('locale: initialization defaults to Chinese without storage or a document', () => {
  setLocale('en');
  Reflect.deleteProperty(globalThis, 'document');

  assert.equal(initializeLocale(null), 'zh');
  assert.equal(getLocale(), 'zh');
});

test('locale: initialization tolerates invalid and blocked storage', () => {
  const documentElement = installDocument();

  assert.equal(initializeLocale({ getItem: () => 'fr' }), 'zh');
  assert.equal(getLocale(), 'zh');
  assert.equal(documentElement.lang, 'zh-CN');

  setLocale('en');
  assert.equal(initializeLocale({
    getItem() {
      throw new Error('storage blocked');
    },
  }), 'zh');
  assert.equal(getLocale(), 'zh');
  assert.equal(documentElement.lang, 'zh-CN');
});

test('locale: subscriptions fire only on changes and can be removed', () => {
  let notifications = 0;
  const unsubscribe = subscribeLocale(() => { notifications += 1; });
  try {
    setLocale('zh');
    assert.equal(notifications, 0);
    setLocale('en');
    assert.equal(notifications, 1);
    setLocale('en');
    assert.equal(notifications, 1);
    setLocale('zh');
    assert.equal(notifications, 2);
  } finally {
    unsubscribe();
  }

  setLocale('en');
  assert.equal(notifications, 2);
});

test('locale: changes persist and update the document even when storage fails', () => {
  const documentElement = installDocument();
  const writes: Array<[string, string]> = [];
  const storage = {
    setItem(key: string, value: string): void {
      writes.push([key, value]);
    },
  };

  changeLocale('en', storage);
  assert.deepEqual(writes, [[LOCALE_STORAGE_KEY, 'en']]);
  assert.equal(getLocale(), 'en');
  assert.equal(documentElement.lang, 'en');

  assert.doesNotThrow(() => changeLocale('zh', {
    setItem() {
      throw new Error('storage blocked');
    },
  }));
  assert.equal(getLocale(), 'zh');
  assert.equal(documentElement.lang, 'zh-CN');
});
