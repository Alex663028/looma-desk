import React from 'react';
import type { Identifier } from '../../../contracts/domain.ts';
import { Badge, Button, Card, EmptyState } from '../../components/primitives.tsx';
import { t } from '../../view-model/i18n.ts';
import { describeKeyStorage } from '../../view-model/credential-view.ts';
import { performAction } from '../../view-model/action-feedback.ts';
import { selectModelsForProvider } from '../../state/selectors.ts';
import type { DiscoveredModels, ModelRow, ProviderRow } from './model-types.ts';

export interface ProvidersCardProps {
  providers: ProviderRow[];
  models: ModelRow[];
  busy: boolean;
  testResult: { ok: boolean; detail: string } | null;
  credentialStatus: { refs: string[]; persistent: boolean } | null;
  onRemoveProvider: (id: Identifier) => void;
  onAddModel: (providerId: Identifier, model: string) => void | Promise<unknown>;
  onTest: (providerId: Identifier, model: string) => void;
  onDiscover: (input: {
    baseUrl?: string; apiKey?: string; credentialRef?: string | null;
    providerId?: Identifier; protocol?: string;
  }) => Promise<DiscoveredModels>;
}

export function ProvidersCard({
  providers,
  models,
  busy,
  testResult,
  credentialStatus,
  onRemoveProvider,
  onAddModel,
  onTest,
  onDiscover,
}: ProvidersCardProps): React.ReactElement {
  const [modelInputs, setModelInputs] = React.useState<Record<string, string>>({});
  const [addingProvider, setAddingProvider] = React.useState<string | null>(null);
  const [addingModels, setAddingModels] = React.useState<Record<string, boolean>>({});
  const [modelErrors, setModelErrors] = React.useState<Record<string, string | null>>({});
  /** Per-provider fetches, so one row's spinner does not disable another. */
  const [providerFetches, setProviderFetches] = React.useState<Record<string, {
    loading: boolean; error: string | null; models: string[];
  }>>({});
  const keyStorage = describeKeyStorage(credentialStatus);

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

  return (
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
  );
}
