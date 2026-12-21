import React from 'react';
import { Button, Card, Field, Toolbar } from '../../components/primitives.tsx';
import { t } from '../../view-model/i18n.ts';
import { describeKeyStorage } from '../../view-model/credential-view.ts';
import { failureDetail, performAction, type ActionResult } from '../../view-model/action-feedback.ts';
import {
  CUSTOM_PRESET_ID,
  deriveLabel,
  looksLoopback,
  newPendingCredentialRef,
  type AddProviderOutcome,
  type DiscoveredModels,
  type PresetRow,
} from './model-types.ts';

export interface AddProviderFormProps {
  presets: PresetRow[];
  busy: boolean;
  /** How the host keeps secrets; null until it has been asked. */
  credentialStatus: { refs: string[]; persistent: boolean } | null;
  onAddProvider: (input: { label: string; protocol: string; baseUrl: string; credentialRef: string | null; local: boolean }) => Promise<AddProviderOutcome>;
  onAddModels: (providerId: string, models: string[]) => Promise<ActionResult>;
  onSetKey: (ref: string, secret: string) => void | Promise<unknown>;
  onClearKey: (ref: string) => void;
  /** Tests a form draft (URL + key, nothing saved) with one short request. */
  onTestDraft: (input: {
    baseUrl: string; apiKey?: string; credentialRef?: string | null;
    protocol?: string; model: string;
  }) => Promise<{ ok: boolean; detail: string }>;
  onDiscover: (input: {
    baseUrl?: string; apiKey?: string; credentialRef?: string | null;
    providerId?: string; protocol?: string;
  }) => Promise<DiscoveredModels>;
}

export function AddProviderForm({
  presets,
  busy,
  credentialStatus,
  onAddProvider,
  onAddModels,
  onSetKey,
  onClearKey,
  onTestDraft,
  onDiscover,
}: AddProviderFormProps): React.ReactElement {
  const initial = presets[0];
  const [presetId, setPresetId] = React.useState(initial?.id ?? CUSTOM_PRESET_ID);
  const [label, setLabel] = React.useState(initial?.label ?? '');
  const [baseUrl, setBaseUrl] = React.useState(initial?.baseUrl ?? '');
  const [protocol, setProtocol] = React.useState(initial?.protocol ?? 'auto');
  // Each form session owns a fresh reference. See newPendingCredentialRef().
  const [credRef, setCredRef] = React.useState(newPendingCredentialRef);
  const [secret, setSecret] = React.useState('');
  const [savingKey, setSavingKey] = React.useState(false);
  const [savingProvider, setSavingProvider] = React.useState(false);
  const [keyError, setKeyError] = React.useState<string | null>(null);
  const [formError, setFormError] = React.useState<string | null>(null);
  /** Models fetched from the form's URL + key, ready to be picked. */
  const [discovered, setDiscovered] = React.useState<DiscoveredModels | null>(null);
  const [selectedModels, setSelectedModels] = React.useState<Set<string>>(new Set());
  const [discovering, setDiscovering] = React.useState(false);
  /** The model a draft connection test should call. */
  const [draftModel, setDraftModel] = React.useState('');
  const [draftTest, setDraftTest] = React.useState<{ ok: boolean; detail: string } | null>(null);
  const [testingDraft, setTestingDraft] = React.useState(false);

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

  return (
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
  );
}
