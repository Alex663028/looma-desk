import React from 'react';
import type { Agent, Identifier } from '../../contracts/domain.ts';
import { Badge, Button, Card, EmptyState, Field, Toolbar } from '../components/primitives.tsx';
import { t } from '../view-model/i18n.ts';
import { describeKeyStorage } from '../view-model/credential-view.ts';
import { performAction } from '../view-model/action-feedback.ts';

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
  onAddProvider,
  onRemoveProvider,
  onAddModel,
  onRemoveModel,
  onSetKey,
  onClearKey,
  onTest,
  onBind,
}: {
  providers: ProviderRow[];
  models: ModelRow[];
  presets: PresetRow[];
  agents: Agent[];
  bindings: Record<Identifier, { providerId: Identifier; model: string }>;
  busy: boolean;
  testResult: { ok: boolean; detail: string } | null;
  credentialStatus: { refs: string[]; persistent: boolean } | null;
  onAddProvider: (input: { label: string; protocol: string; baseUrl: string; credentialRef: string | null; local: boolean }) => void;
  onRemoveProvider: (id: Identifier) => void;
  onAddModel: (providerId: Identifier, model: string) => void | Promise<unknown>;
  onRemoveModel: (providerId: Identifier, model: string) => void;
  onSetKey: (ref: string, secret: string) => void | Promise<unknown>;
  onClearKey: (ref: string) => void;
  onTest: (providerId: Identifier, model: string) => void;
  onBind: (agentId: Identifier, providerId: Identifier | null, model: string | null) => void;
}): React.ReactElement {
  const [presetId, setPresetId] = React.useState(presets[0]?.id ?? '');
  const [label, setLabel] = React.useState('');
  const [baseUrl, setBaseUrl] = React.useState('');
  const credRef = 'default';
  const [secret, setSecret] = React.useState('');
  const [modelInputs, setModelInputs] = React.useState<Record<string, string>>({});
  const [addingProvider, setAddingProvider] = React.useState<string | null>(null);
  const [savingKey, setSavingKey] = React.useState(false);
  const [keyError, setKeyError] = React.useState<string | null>(null);
  const [modelErrors, setModelErrors] = React.useState<Record<string, string | null>>({});

  const preset = presets.find((p) => p.id === presetId);
  const keyStorage = describeKeyStorage(credentialStatus);
  const keyStored = credentialStatus?.refs.includes(credRef) ?? false;

  React.useEffect(() => {
    if (preset) {
      setBaseUrl(preset.baseUrl);
      setLabel((prev) => prev || preset.label);
    }
  }, [preset]);

  function applyPreset(id: string): void {
    const p = presets.find((x) => x.id === id);
    setPresetId(id);
    if (p) { setLabel(p.label); setBaseUrl(p.baseUrl); }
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
              const providerModels = models.filter((m) => m.providerId === p.id);
              return (
                <li className="row" key={p.id}>
                  <div className="row__main">
                    <span className="row__name">
                      {p.label}{' '}
                      <Badge tone={p.local ? 'muted' : 'neutral'}>
                        {p.local ? '本地' : '网络'}
                      </Badge>{' '}
                      <Badge tone={p.hasCredential ? 'active' : 'attention'}>
                        {p.credentialRef === null ? '无需密钥' : p.hasCredential ? '密钥已设置' : '未设置密钥'}
                      </Badge>
                      {p.credentialRef !== null && p.hasCredential && (
                        <Badge tone={credentialStatus?.persistent ? 'active' : 'muted'}>{keyStorage}</Badge>
                      )}
                    </span>
                    <span className="row__sub mono">{p.baseUrl}</span>
                    <span className="row__meta">{p.protocol} · {providerModels.length} 个模型</span>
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
                        {addingProvider === p.id ? t('common.saving') : t('models.models')}
                      </Button>
                      {providerModels[0] && (
                        <Button variant="ghost" disabled={busy} onClick={() => onTest(p.id, providerModels[0]!.model)}>
                          {t('models.test')}
                        </Button>
                      )}
                    </div>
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

      <Card title={t('models.addProvider')}>
        <Field label="预设" hint="预设会填好接口地址，之后仍可修改。">
          <select className="input" value={presetId} onChange={(e) => applyPreset(e.target.value)}>
            {presets.map((p) => (
              <option key={p.id} value={p.id}>{p.label} — {p.local ? '本地' : '网络'}</option>
            ))}
          </select>
        </Field>
        <Field label={t('models.label')}>
          <input className="input" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="OpenAI" />
        </Field>
        <Field label={t('models.baseUrl')} hint="接口根地址，不要带 /chat/completions。">
          <input className="input mono" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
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
          <Button
            variant="primary"
            disabled={busy || !label.trim() || !baseUrl.trim()}
            onClick={() => onAddProvider({
              label: label.trim(),
              protocol: preset?.protocol ?? 'openai-chat',
              baseUrl: baseUrl.trim(),
              credentialRef: preset?.local ? null : credRef,
              local: preset?.local ?? false,
            })}
          >
            {t('models.addProvider')}
          </Button>
        </Toolbar>
      </Card>

      <Card
        title={t('models.bindings')}
        meta={<span>{Object.keys(bindings).length}</span>}
      >
        {agents.length === 0 ? (
          <EmptyState title={t('agents.empty.title')} hint="先创建智能体，再把它绑定到模型。" />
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
                  <div className="row__side">
                    <select
                      className="input"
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
