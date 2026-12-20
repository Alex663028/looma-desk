import React from 'react';
import type { Agent, AgentModelBinding, Identifier, RateWindow } from '../../contracts/domain.ts';
import { Badge, Button, Card, EmptyState, Field, Toolbar } from '../components/primitives.tsx';
import { t } from '../view-model/i18n.ts';
import { describeKeyStorage } from '../view-model/credential-view.ts';
import { failureDetail, performAction, type ActionResult } from '../view-model/action-feedback.ts';
import { formatUntil } from '../view-model/format.ts';
import { selectModelsForProvider } from '../state/selectors.ts';

export interface ProviderRow {
  id: string;
  label: string;
  protocol: string;
  baseUrl: string;
  local: boolean;
  credentialRef: string | null;
  hasCredential: boolean;
}

export interface ModelRow {
  providerId: string;
  model: string;
  label: string;
  priceLabel: string;
  contextWindow: number | null;
}

export interface PresetRow {
  id: string;
  label: string;
  protocol: string;
  baseUrl: string;
  local: boolean;
  hint: string;
}

export interface DiscoveredModels {
  ok: boolean;
  models: string[];
  protocol: string;
  detail: string;
}

export interface AddProviderOutcome {
  ok: boolean;
  providerId: string | null;
  detail: string;
}

/** The synthetic preset that unlocks a hand-typed URL and dialect. */
const CUSTOM_PRESET_ID = 'custom';

function looksLoopback(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/** A name for a provider the person did not name: the endpoint's host. */
function deriveLabel(url: string): string {
  try {
    return new URL(url).hostname || t('models.customPreset');
  } catch {
    return t('models.customPreset');
  }
}

/**
 * A credential name scoped to one unfinished provider form.
 *
 * The old form wrote every provider under `default`. After the first save the next
 * provider silently inherited that key and sent it to a different endpoint. A fresh
 * ref for every add attempt means the host's "one ref, one provider" rule holds even
 * while the person tries several presets in the same form.
 */
function newPendingCredentialRef(): string {
  const uuid = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `provider-draft:${uuid}`;
}

export function ModelsPanel({
  providers,
  models,
  presets,
  agents,
  bindings,
  busy,
  testResult,
  /** How the host keeps secrets; null until it has been asked. */
  credentialStatus,
  rateWindows,
  rateWindowsAt,
  onAddProvider,
  onRemoveProvider,
  onAddModel,
  onAddModels,
  onRemoveModel,
  onSetKey,
  onClearKey,
  onTest,
  onTestDraft,
  onBind,
  onBindFallback,
  onDiscover,
}: {
  providers: ProviderRow[];
  models: ModelRow[];
  presets: PresetRow[];
  agents: Agent[];
  bindings: Record<Identifier, AgentModelBinding>;
  busy: boolean;
  testResult: { ok: boolean; detail: string } | null;
  credentialStatus: { refs: string[]; persistent: boolean } | null;
  /** providers currently inside their own "not before" window, soonest first */
  rateWindows: RateWindow[];
  /** the host's clock when the list was read; 0 before the first read */
  rateWindowsAt: number;
  onAddProvider: (input: { label: string; protocol: string; baseUrl: string; credentialRef: string | null; local: boolean }) => Promise<AddProviderOutcome>;
  onRemoveProvider: (id: Identifier) => void;
  onAddModel: (providerId: Identifier, model: string) => void | Promise<unknown>;
  onAddModels: (providerId: Identifier, models: string[]) => Promise<ActionResult>;
  onRemoveModel: (providerId: Identifier, model: string) => void;
  onSetKey: (ref: string, secret: string) => void | Promise<unknown>;
  onClearKey: (ref: string) => void;
  onTest: (providerId: Identifier, model: string) => void;
  /** Tests a form draft (URL + key, nothing saved) with one short request. */
  onTestDraft: (input: {
    baseUrl: string; apiKey?: string; credentialRef?: string | null;
    protocol?: string; model: string;
  }) => Promise<{ ok: boolean; detail: string }>;
  onBind: (agentId: Identifier, providerId: Identifier | null, model: string | null) => void;
  /** Sets the second model tried when the primary fails; nulls clear it. */
  onBindFallback: (agentId: Identifier, providerId: Identifier | null, model: string | null) => void;
  onDiscover: (input: {
    baseUrl?: string; apiKey?: string; credentialRef?: string | null;
    providerId?: Identifier; protocol?: string;
  }) => Promise<DiscoveredModels>;
}): React.ReactElement {
  const initial = presets[0];
  const [presetId, setPresetId] = React.useState(initial?.id ?? CUSTOM_PRESET_ID);
  const [label, setLabel] = React.useState(initial?.label ?? '');
  const [baseUrl, setBaseUrl] = React.useState(initial?.baseUrl ?? '');
  const [protocol, setProtocol] = React.useState(initial?.protocol ?? 'auto');
  // Each form session owns a fresh reference. See newPendingCredentialRef().
  const [credRef, setCredRef] = React.useState(newPendingCredentialRef);
  const [secret, setSecret] = React.useState('');
  const [modelInputs, setModelInputs] = React.useState<Record<string, string>>({});
  const [addingProvider, setAddingProvider] = React.useState<string | null>(null);
  const [addingModels, setAddingModels] = React.useState<Record<string, boolean>>({});
  const [savingKey, setSavingKey] = React.useState(false);
  const [savingProvider, setSavingProvider] = React.useState(false);
  const [keyError, setKeyError] = React.useState<string | null>(null);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [modelErrors, setModelErrors] = React.useState<Record<string, string | null>>({});
  /** Models fetched from the form's URL + key, ready to be picked. */
  const [discovered, setDiscovered] = React.useState<DiscoveredModels | null>(null);
  const [selectedModels, setSelectedModels] = React.useState<Set<string>>(new Set());
  const [discovering, setDiscovering] = React.useState(false);
  /** The model a draft connection test should call. */
  const [draftModel, setDraftModel] = React.useState('');
  const [draftTest, setDraftTest] = React.useState<{ ok: boolean; detail: string } | null>(null);
  const [testingDraft, setTestingDraft] = React.useState(false);
  /** Per-provider fetches, so one row's spinner does not disable another. */
  const [providerFetches, setProviderFetches] = React.useState<Record<string, {
    loading: boolean; error: string | null; models: string[];
  }>>({});

  // Presets come from the first host refresh. If this panel mounted before that
  // answered, the form starts on an empty Custom and must be seeded once the
  // presets arrive; without this it would stay blank while the select shows one.
  const presetsSeeded = React.useRef(presets.length > 0);
  React.useEffect(() => {
    if (presetsSeeded.current || presets.length === 0) return;
    presetsSeeded.current = true;
    const first = presets[0];
    if (!first) return;
    // Only fill an untouched form: a person who started typing while the first
    // refresh was in flight keeps exactly what they entered.
    setPresetId((current) => (current === CUSTOM_PRESET_ID ? first.id : current));
    setLabel((current) => current || first.label);
    setBaseUrl((current) => current || first.baseUrl);
    setProtocol((current) => (current === 'auto' ? first.protocol : current));
  }, [presets]);

  const isCustom = presetId === CUSTOM_PRESET_ID;
  const preset = presets.find((p) => p.id === presetId);
  const effectiveProtocol = isCustom
    ? (protocol === 'auto' ? (discovered?.protocol ?? 'openai-chat') : protocol)
    : (preset?.protocol ?? 'openai-chat');
  const effectiveLocal = isCustom ? looksLoopback(baseUrl) : (preset?.local ?? false);
  const keyStorage = describeKeyStorage(credentialStatus);
  const keyStored = credentialStatus?.refs.includes(credRef) ?? false;
  // A loopback runtime (Ollama, LM Studio) needs no key; anything else does.
  const canFetch = baseUrl.trim().length > 0 && (effectiveLocal || secret.trim().length > 0 || keyStored);
  const rotateCredential = React.useCallback((): void => {
    setCredRef(newPendingCredentialRef());
    setSecret('');
    setKeyError(null);
    setDiscovered(null);
    setSelectedModels(new Set());
    setDraftTest(null);
  }, []);
  // Fetching gives a candidate model for the test; typing one also works, so a
  // person can test before (or without) listing.
  const draftTestModel = draftModel.trim() || discovered?.models[0] || '';
  const canTestDraft = canFetch && draftTestModel.length > 0;

  function applyPreset(id: string): void {
    // A key saved for the previous preset must never silently authenticate the new
    // endpoint. Rotate before the next save/fetch; the old ref stays only for the
    // provider that was actually added with it.
    if (keyStored) rotateCredential();
    setPresetId(id);
    setDiscovered(null);
    setSelectedModels(new Set());
    setFormError(null);
    setDraftTest(null);
    if (id === CUSTOM_PRESET_ID) {
      setLabel('');
      setBaseUrl('');
      setProtocol('auto');
      return;
    }
    const p = presets.find((x) => x.id === id);
    if (p) { setLabel(p.label); setBaseUrl(p.baseUrl); setProtocol(p.protocol); }
  }

  async function addModel(providerId: string): Promise<void> {
    const model = (modelInputs[providerId] ?? '').trim();
    if (!model || addingProvider !== null) return;
    setModelErrors((errors) => ({ ...errors, [providerId]: null }));
    setAddingProvider(providerId);
    try {
      await performAction(
        () => onAddModel(providerId, model),
        () => setModelInputs((inputs) => (
          (inputs[providerId] ?? '').trim() === model
            ? { ...inputs, [providerId]: '' }
            : inputs
        )),
        (message) => setModelErrors((errors) => ({ ...errors, [providerId]: message })),
      );
    } finally {
      setAddingProvider(null);
    }
  }

  /** Adds one fetched model straight to a saved provider. */
  async function addFetchedModel(providerId: string, model: string): Promise<void> {
    setAddingModels((state) => ({ ...state, [providerId]: true }));
    setModelErrors((errors) => ({ ...errors, [providerId]: null }));
    try {
      await performAction(
        () => onAddModel(providerId, model),
        () => {
          setProviderFetches((state) => {
            const current = state[providerId];
            if (!current) return state;
            return {
              ...state,
              [providerId]: { ...current, models: current.models.filter((m) => m !== model) },
            };
          });
        },
        (message) => setModelErrors((errors) => ({ ...errors, [providerId]: message })),
      );
    } finally {
      setAddingModels((state) => ({ ...state, [providerId]: false }));
    }
  }

  /** Asks the provider behind the form's URL + key for its model list. */
  async function fetchForForm(): Promise<void> {
    if (discovering || !baseUrl.trim()) return;
    setFormError(null);
    setDiscovered(null);
    setSelectedModels(new Set());
    setDiscovering(true);
    try {
      const result = await onDiscover({
        baseUrl: baseUrl.trim(),
        apiKey: secret.trim() || undefined,
        credentialRef: secret.trim() ? undefined : credRef,
        protocol: isCustom ? protocol : preset?.protocol,
      });
      if (!result.ok) {
        setFormError(`${t('models.fetchFailed')}：${result.detail}`);
        return;
      }
      setDiscovered(result);
      if (result.models[0]) setDraftModel((current) => current || result.models[0]!);
      if (isCustom && protocol === 'auto') setProtocol(result.protocol);
    } finally {
      setDiscovering(false);
    }
  }

  /**
   * Tests the form's URL + key against one model, before anything is saved.
   *
   * The key travels to the host only for this request; the panel never stores or
   * echoes it. A success here says the endpoint, the key and the model id all work.
   */
  async function testDraft(): Promise<void> {
    if (testingDraft || !draftTestModel) return;
    setDraftTest(null);
    setFormError(null);
    setTestingDraft(true);
    try {
      const result = await onTestDraft({
        baseUrl: baseUrl.trim(),
        apiKey: secret.trim() || undefined,
        credentialRef: secret.trim() ? undefined : credRef,
        protocol: isCustom ? effectiveProtocol : preset?.protocol,
        model: draftTestModel,
      });
      setDraftTest(result);
    } finally {
      setTestingDraft(false);
    }
  }

  /** Asks a saved provider for its list; the host resolves the stored key. */
  async function fetchForProvider(provider: ProviderRow): Promise<void> {
    setProviderFetches((state) => ({
      ...state,
      [provider.id]: { loading: true, error: null, models: state[provider.id]?.models ?? [] },
    }));
    try {
      const result = await onDiscover({ providerId: provider.id });
      if (!result.ok) {
        setProviderFetches((state) => ({
          ...state,
          [provider.id]: { loading: false, error: `${t('models.fetchFailed')}：${result.detail}`, models: [] },
        }));
        return;
      }
      const known = new Set(models.filter((m) => m.providerId === provider.id).map((m) => m.model));
      setProviderFetches((state) => ({
        ...state,
        [provider.id]: { loading: false, error: null, models: result.models.filter((m) => !known.has(m)) },
      }));
    } catch (error) {
      setProviderFetches((state) => ({
        ...state,
        [provider.id]: {
          loading: false,
          error: `${t('models.fetchFailed')}：${error instanceof Error ? error.message : String(error)}`,
          models: [],
        },
      }));
    }
  }

  async function saveKey(): Promise<void> {
    const value = secret;
    if (!value.trim() || savingKey) return;
    setKeyError(null);
    setSavingKey(true);
    try {
      await performAction(
        () => onSetKey(credRef, value),
        () => setSecret((current) => current === value ? '' : current),
        setKeyError,
      );
    } finally {
      setSavingKey(false);
    }
  }

  function toggleModel(model: string): void {
    setSelectedModels((current) => {
      const next = new Set(current);
      if (next.has(model)) next.delete(model); else next.add(model);
      return next;
    });
  }

  /**
   * Saves the form as one action: the key (when typed and needed), the provider,
   * then every selected model. Saving the key here matters: the person fetched the
   * list with it, so leaving it unsaved would produce a provider that lists models
   * but cannot call them.
   */
  async function saveProvider(): Promise<void> {
    if (busy || savingProvider || !baseUrl.trim()) return;
    setFormError(null);
    setSavingProvider(true);
    try {
      // Being on loopback is not the same as being keyless: a local gateway can
      // still demand a token. What decides is whether the person typed one (or
      // already saved one this session). Only a keyless form saves no credential.
      const needsKey = secret.trim().length > 0 || keyStored;
      if (needsKey && secret.trim()) {
        const saved = await onSetKey(credRef, secret);
        const failure = failureDetail(saved);
        if (failure) { setFormError(failure); return; }
        setSecret('');
      }
      const result = await onAddProvider({
        label: label.trim() || deriveLabel(baseUrl),
        protocol: effectiveProtocol,
        baseUrl: baseUrl.trim(),
        credentialRef: needsKey ? credRef : null,
        local: effectiveLocal,
      });
      if (!result.ok) {
        setFormError(result.detail);
        return;
      }
      // The key ref is now owned by the saved provider. Any further addition from
      // this panel must start with a fresh ref, never that provider's credential.
      rotateCredential();
      // A success without an id would leave the selected models unadded and
      // silently lost; treat it as a failure instead of pretending otherwise.
      if (selectedModels.size > 0) {
        if (!result.providerId) {
          setFormError(t('common.actionFailed'));
          return;
        }
        const added = await onAddModels(result.providerId, [...selectedModels]);
        if (!added.ok) { setFormError(added.detail); return; }
      }
      setDiscovered(null);
      setSelectedModels(new Set());
    } finally {
      setSavingProvider(false);
    }
  }

  // Windows were measured at `rateWindowsAt`. Rendering against that same instant keeps
  // a row from reading "in -2s" between a refresh and the next re-render.
  const now = rateWindowsAt > 0 ? rateWindowsAt : Date.now();

  return (
    <div className="panel">
      <Card
        title={t('models.providers')}
        meta={<span>{providers.length}</span>}
      >
        {providers.length === 0 ? (
          <EmptyState title={t('models.empty.title')} hint={t('models.empty.hint')} />
        ) : (
          <ul className="rows">
            {providers.map((p) => {
              const providerModels = selectModelsForProvider(models, p.id);
              const fetchState = providerFetches[p.id];
              // A ref that resolves means the key is there; one that does not is
              // recoverable only by typing it again, which discovery cannot do.
              const canFetchSaved = p.credentialRef === null || p.hasCredential;
              return (
                <li className="row" key={p.id}>
                  <div className="row__main">
                    <span className="row__name">
                      {p.label}{' '}
                      <Badge tone={p.local ? 'muted' : 'neutral'}>
                        {p.local ? t('models.badgeLocal') : t('models.badgeNetwork')}
                      </Badge>{' '}
                      <Badge tone={p.hasCredential ? 'active' : 'attention'}>
                        {p.credentialRef === null ? t('models.badgeNoKey') : p.hasCredential ? t('models.badgeKeySet') : t('models.badgeKeyMissing')}
                      </Badge>
                      {p.credentialRef !== null && p.hasCredential && (
                        <Badge tone={credentialStatus?.persistent ? 'active' : 'muted'}>{keyStorage}</Badge>
                      )}
                    </span>
                    <span className="row__sub mono">{p.baseUrl}</span>
                    <span className="row__meta">{p.protocol} · {t('models.modelCount', { n: providerModels.length })}</span>
                    {providerModels.map((m) => (
                      <span className="row__meta" key={m.model}>
                        · {m.label} ({m.priceLabel})
                      </span>
                    ))}
                    <div className="toolbar">
                      <input
                        className="input"
                        placeholder={t('models.addModelPlaceholder')}
                        value={modelInputs[p.id] ?? ''}
                        onChange={(e) => setModelInputs({ ...modelInputs, [p.id]: e.target.value })}
                      />
                      {modelErrors[p.id] && (
                        <p className="hint hint--danger" role="alert">{modelErrors[p.id]}</p>
                      )}
                      <Button
                        variant="secondary"
                        disabled={busy || addingProvider !== null || !(modelInputs[p.id] ?? '').trim()}
                        onClick={() => { void addModel(p.id); }}
                      >
                        {addingProvider === p.id ? t('common.saving') : t('models.addModel')}
                      </Button>
                      <Button
                        variant="ghost"
                        disabled={fetchState?.loading === true || !canFetchSaved}
                        title={canFetchSaved ? undefined : t('models.fetchNeedsKey')}
                        onClick={() => { void fetchForProvider(p); }}
                      >
                        {fetchState?.loading ? t('models.fetching') : t('models.fetchModels')}
                      </Button>
                      {providerModels[0] && (
                        <Button variant="ghost" disabled={busy} onClick={() => onTest(p.id, providerModels[0]!.model)}>
                          {t('models.test')}
                        </Button>
                      )}
                    </div>
                    {fetchState?.error && <p className="hint hint--danger" role="alert">{fetchState.error}</p>}
                    {fetchState && !fetchState.loading && !fetchState.error && fetchState.models.length === 0 && (
                      <p className="hint">{t('models.fetchNothingNew')}</p>
                    )}
                    {fetchState && !fetchState.loading && !fetchState.error && fetchState.models.length > 0 && (
                      <div className="chips" aria-label={t('models.selectHint')}>
                        {fetchState.models.map((model) => (
                          <button
                            type="button"
                            key={model}
                            className="chip"
                            disabled={addingModels[p.id] === true}
                            title={t('models.addModel')}
                            onClick={() => { void addFetchedModel(p.id, model); }}
                          >
                            + {model}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="row__side">
                    <Button variant="danger" onClick={() => onRemoveProvider(p.id)}>{t('common.delete')}</Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {testResult && (
          <p className={`hint ${testResult.ok ? '' : 'hint--danger'}`}>
            {testResult.ok ? t('models.testOk') : t('models.testFailed')}: {testResult.detail}
          </p>
        )}
      </Card>

      {/* A window is the provider telling us a time. Showing it is what turns "why did
          that turn come back from the other model" into a fact instead of a guess. */}
      {rateWindows.length > 0 && (
        <Card title={t('models.cooling.title')} meta={<span>{rateWindows.length}</span>}>
          <p className="hint">{t('models.cooling.hint')}</p>
          <ul className="rows">
            {rateWindows.map((w) => (
              <li className="row" key={`${w.providerId}::${w.model}`}>
                <div className="row__main">
                  <span className="row__name">
                    {providers.find((p) => p.id === w.providerId)?.label ?? w.providerId}
                    {' · '}
                    {w.model || t('models.cooling.allModels')}
                  </span>
                  <span className="row__meta">
                    {t('models.cooling.until', { time: formatUntil(w.until, now) })}
                    {' · '}
                    {t('models.cooling.source', { header: w.source })}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card title={t('models.addProvider')}>
        <Field label={t('models.presetLabel')} hint={t('models.presetHint')}>
          <select className="input" value={presetId} onChange={(e) => applyPreset(e.target.value)}>
            {presets.map((p) => (
              <option key={p.id} value={p.id}>{p.label} — {p.local ? t('models.badgeLocal') : t('models.badgeNetwork')}</option>
            ))}
            <option value={CUSTOM_PRESET_ID}>{t('models.customPreset')}</option>
          </select>
        </Field>
        {isCustom && (
          <Field label={t('models.protocol')} hint={t('models.customHint')}>
            <select className="input" value={protocol} onChange={(e) => setProtocol(e.target.value)}>
              <option value="auto">{t('models.protocolAuto')}</option>
              <option value="openai-chat">OpenAI-compatible</option>
              <option value="anthropic-messages">Anthropic-compatible</option>
            </select>
          </Field>
        )}
        <Field label={t('models.label')}>
          <input className="input" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="OpenAI" />
        </Field>
        <Field label={t('models.baseUrl')} hint={t('models.baseUrlHint')}>
          {/* Editing the URL invalidates a list fetched for the old one: those ids
              came from another endpoint, and saving them under this one would be a lie. */}
          <input
            className="input mono"
            value={baseUrl}
            onChange={(e) => {
              // A stored key belongs to the URL it was saved for. Editing the URL
              // after saving must not send that key to the newly typed host.
              if (keyStored) rotateCredential();
              setBaseUrl(e.target.value);
              setDiscovered(null);
              setSelectedModels(new Set());
            }}
          />
        </Field>
        <Field
          label={t('models.apiKey')}
          hint={`${t('models.apiKeyHint')} ${keyStored ? keyStorage : ''} ${preset?.hint ?? ''}`.trim()}
        >
          <input
            className="input"
            type="password"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            placeholder={t('models.secretPlaceholder')}
          />
        </Field>
        {keyError && <p className="hint hint--danger" role="alert">{keyError}</p>}
        <Toolbar>
          <Button
            variant="secondary"
            disabled={savingKey || !secret.trim()}
            onClick={() => { void saveKey(); }}
          >
            {savingKey ? t('common.saving') : t('models.saveKey')}
          </Button>
          {/* A key that is on disk needs a way off it that does not require deleting
              the provider too. */}
          {keyStored && (
            <Button variant="ghost" onClick={() => onClearKey(credRef)}>
              {t('models.clearKey')}
            </Button>
          )}
        </Toolbar>
        <Toolbar>
          {/* The point of this row: a URL + key are enough to ask the provider what
              it serves, before anything is written to the registry. */}
          <Button
            variant="secondary"
            disabled={discovering || !canFetch}
            onClick={() => { void fetchForForm(); }}
          >
            {discovering ? t('models.fetching') : t('models.fetchModels')}
          </Button>
          <span className="hint">{t('models.fetchHint')}</span>
        </Toolbar>
        {formError && <p className="hint hint--danger" role="alert">{formError}</p>}
        {discovered && discovered.models.length > 0 && (
          <div>
            <p className="hint">{t('models.fetched', { n: discovered.models.length })} · {t('models.selectHint')}</p>
            <div className="chips">
              {discovered.models.map((model) => (
                <button
                  type="button"
                  key={model}
                  className={`chip ${selectedModels.has(model) ? 'chip--on' : ''}`}
                  aria-pressed={selectedModels.has(model)}
                  onClick={() => toggleModel(model)}
                >
                  {selectedModels.has(model) ? '✓ ' : ''}{model}
                </button>
              ))}
            </div>
          </div>
        )}
        <Field
          label={t('models.testModel')}
          hint={t('models.testModelHint')}
        >
          <input
            className="input"
            value={draftModel}
            onChange={(e) => { setDraftModel(e.target.value); setDraftTest(null); }}
            placeholder={discovered?.models[0] ?? 'gpt-4o-mini'}
          />
        </Field>
        <Toolbar>
          {/* Proves the URL and key can actually answer before any of it is saved;
              the request is one short prompt and bills a handful of tokens at most. */}
          <Button
            variant="secondary"
            disabled={testingDraft || !canTestDraft}
            onClick={() => { void testDraft(); }}
          >
            {testingDraft ? t('models.testing') : t('models.test')}
          </Button>
          <span className="hint">{t('models.testHint')}</span>
        </Toolbar>
        {draftTest && (
          <p className={`hint ${draftTest.ok ? '' : 'hint--danger'}`} role={draftTest.ok ? undefined : 'alert'}>
            {draftTest.ok ? t('models.testOk') : t('models.testFailed')}: {draftTest.detail}
          </p>
        )}
        <Toolbar>
          <Button
            variant="primary"
            disabled={busy || savingProvider || !baseUrl.trim()}
            onClick={() => { void saveProvider(); }}
          >
            {savingProvider
              ? t('common.saving')
              : selectedModels.size > 0
                ? t('models.addProviderWithModels', { n: selectedModels.size })
                : t('models.addProvider')}
          </Button>
        </Toolbar>
      </Card>

      <Card
        title={t('models.bindings')}
        meta={<span>{Object.keys(bindings).length}</span>}
      >
        {agents.length === 0 ? (
          <EmptyState title={t('agents.empty.title')} hint={t('models.bindHint')} />
        ) : (
          <ul className="rows">
            {agents.filter((a) => a.state !== 'archived').map((a) => {
              const current = bindings[a.id];
              return (
                <li className="row" key={a.id}>
                  <div className="row__main">
                    <span className="row__name">{a.displayName}</span>
                    <span className="row__meta">
                      {current ? `${current.providerId} · ${current.model}` : t('models.unbound')}
                    </span>
                  </div>
                  <div className="row__side row__side--stack">
                    <select
                      className="input"
                      aria-label={t('models.primary')}
                      value={current ? `${current.providerId}::${current.model}` : ''}
                      onChange={(e) => {
                        const v = e.target.value;
                        if (!v) { onBind(a.id, null, null); return; }
                        const [providerId, model] = v.split('::');
                        if (providerId && model) onBind(a.id, providerId, model);
                      }}
                    >
                      <option value="">{t('models.unbound')}</option>
                      {models.map((m) => (
                        <option key={`${m.providerId}::${m.model}`} value={`${m.providerId}::${m.model}`}>
                          {m.label} ({m.priceLabel})
                        </option>
                      ))}
                    </select>
                    {/* Only meaningful with a primary: a fallback is tried after
                        that one fails, not on its own. */}
                    {current && (
                      <select
                        className="input"
                        aria-label={t('models.fallback')}
                        title={t('models.fallbackHint')}
                        value={current.fallback ? `${current.fallback.providerId}::${current.fallback.model}` : ''}
                        onChange={(e) => {
                          const v = e.target.value;
                          if (!v) { onBindFallback(a.id, null, null); return; }
                          const [providerId, model] = v.split('::');
                          if (providerId && model) onBindFallback(a.id, providerId, model);
                        }}
                      >
                        <option value="">{t('models.noFallback')}</option>
                        {models
                          .filter((m) => !(m.providerId === current.providerId && m.model === current.model))
                          .map((m) => (
                            <option key={`${m.providerId}::${m.model}`} value={`${m.providerId}::${m.model}`}>
                              {m.label} ({m.priceLabel})
                            </option>
                          ))}
                      </select>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}
