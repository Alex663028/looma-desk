import React from 'react';
import type { Identifier, InjectionLog, MemoryRecord, MemoryScope } from '../../contracts/domain.ts';
import type { ActionResult } from '../view-model/action-feedback.ts';
import { performAction } from '../view-model/action-feedback.ts';
import { archiveUrl } from '../view-model/export-view.ts';
import { Badge, Button, Card, EmptyState, ErrorBanner, Field } from '../components/primitives.tsx';
import { formatRelativeTime, formatUntil, truncate } from '../view-model/format.ts';
import { t } from '../view-model/i18n.ts';
import { isMemoryExpired, selectMemoryScopeCounts, selectVisibleMemories } from '../state/selectors.ts';

const SCOPES: MemoryScope[] = ['session', 'long-term', 'persona', 'shared'];

const TONE: Record<MemoryScope, 'neutral' | 'active' | 'attention' | 'muted'> = {
  session: 'muted',
  'long-term': 'active',
  persona: 'attention',
  shared: 'neutral',
};

export interface MemoryPatch {
  text?: string;
  keywords?: string[];
  importance?: number;
  expiresAt?: number | null;
}

export interface MemoryExportResult {
  ok: boolean;
  filename: string;
  document: string | null;
  detail: string;
}

export interface MemoryPanelProps {
  memories: MemoryRecord[];
  injections: InjectionLog[];
  busy: boolean;
  error: string | null;
  now: number;
  onWrite: (text: string, scope: string) => void | Promise<unknown>;
  onForget: (recordId: Identifier) => void;
  onEdit: (recordId: Identifier, patch: MemoryPatch) => Promise<ActionResult>;
  onClearAll: () => Promise<ActionResult>;
  onExport: () => Promise<MemoryExportResult>;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function toLocalInput(ms: number | null): string {
  if (ms === null) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function parseLocalInput(value: string): number | null | 'invalid' {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const ms = new Date(trimmed).getTime();
  return Number.isFinite(ms) ? ms : 'invalid';
}

function parseKeywords(value: string): string[] {
  return value
    .split(/[,，]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function download(document: string, filename: string): void {
  try {
    const url = archiveUrl(document);
    const link = window.document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    link.click();
    // Revoking in the same tick can cancel the download before the browser has
    // opened the blob URL; a short delay leaves the save intact and still frees it.
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  } catch {
    // A blocked download must not break the panel; the person can still export again.
  }
}

export function MemoryPanel({
  memories,
  injections,
  busy,
  error,
  now,
  onWrite,
  onForget,
  onEdit,
  onClearAll,
  onExport,
}: MemoryPanelProps): React.ReactElement {
  const [text, setText] = React.useState('');
  const [scope, setScope] = React.useState<MemoryScope>('long-term');
  const [filter, setFilter] = React.useState<'all' | MemoryScope>('all');
  const [stateFilter, setStateFilter] = React.useState<'all' | 'active' | 'expired'>('all');
  const [query, setQuery] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [localError, setLocalError] = React.useState<string | null>(null);
  const [clearArmed, setClearArmed] = React.useState(false);

  const [editingId, setEditingId] = React.useState<Identifier | null>(null);
  const [draft, setDraft] = React.useState({
    text: '',
    keywords: '',
    importance: '0.5',
    expires: '',
    baselineText: '',
    baselineKeywords: '',
  });

  function isExpired(record: MemoryRecord): boolean {
    return isMemoryExpired(record, now);
  }

  const visible = selectVisibleMemories(memories, { scope: filter, stateFilter, query, now });
  const scopeCounts = selectMemoryScopeCounts(memories);

  const errorText = localError ?? error;

  async function save(): Promise<void> {
    const value = text.trim();
    if (!value || saving) return;
    setLocalError(null);
    setSaving(true);
    try {
      await performAction(
        () => onWrite(value, scope),
        // Only discard the draft after the host has persisted it. Text typed while
        // the request was in flight belongs to the next draft and is not cleared.
        () => setText((current) => current.trim() === value ? '' : current),
        setLocalError,
      );
    } finally {
      setSaving(false);
    }
  }

  function beginEdit(record: MemoryRecord): void {
    setLocalError(null);
    setEditingId(record.id);
    setDraft({
      text: record.text,
      keywords: record.keywords.join(', '),
      importance: String(record.importance),
      expires: toLocalInput(record.expiresAt),
      baselineText: record.text,
      baselineKeywords: record.keywords.join(', '),
    });
  }

  async function saveEdit(recordId: Identifier): Promise<void> {
    if (busy) return;
    const value = draft.text.trim();
    if (!value) return;
    if (draft.importance.trim() === '') {
      setLocalError(t('memory.importanceInvalid'));
      return;
    }
    const importance = Number(draft.importance);
    if (!Number.isFinite(importance) || importance < 0 || importance > 1) {
      setLocalError(t('memory.importanceInvalid'));
      return;
    }
    const expiry = parseLocalInput(draft.expires);
    if (expiry === 'invalid') {
      setLocalError(t('memory.expiresInvalid'));
      return;
    }
    setLocalError(null);
    // Send only the fields that actually changed. Always sending `keywords` kept a
    // stale keyword list after a text edit, and always sending `text` made the host
    // retokenise (and overwrite custom keywords) even when only importance or expiry
    // was touched.
    const patch: MemoryPatch = { importance, expiresAt: expiry };
    if (value !== draft.baselineText) patch.text = value;
    if (draft.keywords !== draft.baselineKeywords) patch.keywords = parseKeywords(draft.keywords);
    try {
      const result = await onEdit(recordId, patch);
      if (result && result.ok) {
        setEditingId(null);
      } else if (result?.detail) {
        setLocalError(result.detail);
      }
    } catch (e) {
      setLocalError(messageOf(e));
    }
  }

  async function clearAll(): Promise<void> {
    if (busy) return;
    if (!clearArmed) {
      setLocalError(null);
      setClearArmed(true);
      return;
    }
    setClearArmed(false);
    setLocalError(null);
    try {
      const result = await onClearAll();
      if (result && !result.ok && result.detail) setLocalError(result.detail);
    } catch (e) {
      setLocalError(messageOf(e));
    }
  }

  async function exportAll(): Promise<void> {
    if (busy) return;
    setLocalError(null);
    try {
      const result = await onExport();
      if (result && result.ok && result.document) {
        download(result.document, result.filename);
      } else if (result && result.detail) {
        setLocalError(result.detail);
      }
    } catch (e) {
      setLocalError(messageOf(e));
    }
  }

  function forget(recordId: Identifier): void {
    if (editingId === recordId) setEditingId(null);
    onForget(recordId);
  }

  return (
    <div className="panel">
      {errorText && <ErrorBanner message={errorText} />}

      <Card title={t('memory.title')} meta={memories.length}>
        <div className="toolbar">
          <input
            className="input input--search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('memory.searchPlaceholder')}
            aria-label={t('memory.search')}
          />
        </div>
        <div className="chips">
          <button type="button" className={`chip${filter === 'all' ? ' chip--on' : ''}`} onClick={() => setFilter('all')}>
            {t('common.all')} ({memories.length})
          </button>
          {SCOPES.map((s) => {
            const n = scopeCounts[s];
            return (
              <button
                key={s}
                type="button"
                className={`chip${filter === s ? ' chip--on' : ''}`}
                aria-pressed={filter === s}
                onClick={() => setFilter(s)}
              >
                {t(`memory.scope.${s}`)} ({n})
              </button>
            );
          })}
        </div>
        <div className="chips">
          <button
            type="button"
            className={`chip${stateFilter === 'all' ? ' chip--on' : ''}`}
            aria-pressed={stateFilter === 'all'}
            onClick={() => setStateFilter('all')}
          >
            {t('common.all')}
          </button>
          <button
            type="button"
            className={`chip${stateFilter === 'active' ? ' chip--on' : ''}`}
            aria-pressed={stateFilter === 'active'}
            onClick={() => setStateFilter('active')}
          >
            {t('memory.state.active')}
          </button>
          <button
            type="button"
            className={`chip${stateFilter === 'expired' ? ' chip--on' : ''}`}
            aria-pressed={stateFilter === 'expired'}
            onClick={() => setStateFilter('expired')}
          >
            {t('memory.state.expired')}
          </button>
        </div>

        {memories.length === 0 ? (
          <EmptyState title={t('memory.empty.title')} hint={t('memory.empty.hint')} />
        ) : visible.length === 0 ? (
          <EmptyState title={t('memory.emptyFiltered')} hint={t('memory.emptyFilteredHint')} />
        ) : (
          <ul className="rows">
            {visible.map((m) => {
              const expired = isExpired(m);
              if (editingId === m.id) {
                return (
                  <li className="row row--peek" key={m.id}>
                    <div className="row__main">
                      <Field label={t('memory.fact')}>
                        <textarea
                          className="input input--area"
                          rows={3}
                          value={draft.text}
                          onChange={(e) => setDraft({ ...draft, text: e.target.value })}
                        />
                      </Field>
                      <Field label={t('memory.keywordsField')} hint={t('memory.keywordsHint')}>
                        <input
                          className="input"
                          value={draft.keywords}
                          onChange={(e) => setDraft({ ...draft, keywords: e.target.value })}
                          placeholder={t('memory.keywordsPlaceholder')}
                        />
                      </Field>
                      <Field label={t('memory.importanceField')}>
                        <input
                          className="input input--compact"
                          type="number"
                          min="0"
                          max="1"
                          step="0.05"
                          value={draft.importance}
                          onChange={(e) => setDraft({ ...draft, importance: e.target.value })}
                        />
                      </Field>
                      <Field label={t('memory.expiresField')} hint={t('memory.expiresHint')}>
                        <div className="toolbar">
                          <input
                            className="input input--compact"
                            type="datetime-local"
                            value={draft.expires}
                            onChange={(e) => setDraft({ ...draft, expires: e.target.value })}
                          />
                          <Button
                            variant="ghost"
                            onClick={() => setDraft({ ...draft, expires: '' })}
                          >
                            {t('memory.expiresClear')}
                          </Button>
                        </div>
                      </Field>
                      <div className="toolbar">
                        <Button
                          variant="primary"
                          disabled={busy || draft.text.trim() === ''}
                          onClick={() => { void saveEdit(m.id); }}
                        >
                          {t('common.save')}
                        </Button>
                        <Button onClick={() => setEditingId(null)}>{t('common.cancel')}</Button>
                      </div>
                    </div>
                  </li>
                );
              }
              return (
                <li className="row" key={m.id}>
                  <div className="row__main">
                    <span className="row__sub">{truncate(m.text, 240)}</span>
                    <span className="row__meta">
                      {t('memory.importance', { n: m.importance.toFixed(2) })}
                      {' · '}
                      {m.expiresAt === null
                        ? t('memory.noExpiry')
                        : expired
                          ? t('memory.state.expired')
                          : `${t('memory.expires')} · ${formatUntil(m.expiresAt, now)}`}
                    </span>
                    {m.keywords.length > 0 && (
                      <span className="row__meta">
                        {t('memory.keywordsList', { list: m.keywords.join(', ') })}
                      </span>
                    )}
                    {(m.ownerId !== null || m.groupId !== null) && (
                      <span className="row__meta">
                        {m.ownerId !== null && t('memory.ownerScope', { id: m.ownerId })}
                        {m.ownerId !== null && m.groupId !== null && ' · '}
                        {m.groupId !== null && t('memory.groupScope', { id: m.groupId })}
                      </span>
                    )}
                  </div>
                  <div className="row__side row__side--stack">
                    <Badge tone={TONE[m.scope]}>{t(`memory.scope.${m.scope}`)}</Badge>
                    {expired && <Badge tone="danger">{t('memory.state.expired')}</Badge>}
                    <span className="row__meta">{formatRelativeTime(m.createdAt, now)}</span>
                    <div className="toolbar">
                      <Button variant="ghost" onClick={() => beginEdit(m)}>{t('memory.edit')}</Button>
                      <Button variant="ghost" onClick={() => forget(m.id)}>{t('memory.forget')}</Button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        <div className="toolbar">
          <Button disabled={busy} onClick={() => { void exportAll(); }}>
            {busy ? t('memory.exporting') : t('memory.export')}
          </Button>
          <Button
            variant={clearArmed ? 'danger' : 'ghost'}
            disabled={busy || memories.length === 0}
            onClick={() => { void clearAll(); }}
          >
            {clearArmed ? t('memory.clearConfirm') : t('memory.clearAll')}
          </Button>
          <span className="hint">{t('memory.clearHint')}</span>
        </div>
      </Card>

      <Card title={t('memory.remember')}>
        <Field label={t('memory.scope')} hint={t('memory.scopeHint')}>
          <select className="input" value={scope} onChange={(e) => setScope(e.target.value as MemoryScope)}>
            {SCOPES.map((s) => <option key={s} value={s}>{t(`memory.scope.${s}`)}</option>)}
          </select>
        </Field>
        <Field label={t('memory.fact')}>
          <textarea
            className="input input--area"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={t('memory.factPlaceholder')}
            rows={3}
          />
        </Field>
        <Button
          variant="primary"
          disabled={saving || text.trim().length === 0}
          onClick={() => { void save(); }}
        >
          {saving ? t('common.saving') : t('memory.save')}
        </Button>
      </Card>

      <Card title={t('memory.injections')} meta={injections.length}>
        <p className="hint">{t('memory.injectionsHint')}</p>
        {injections.length === 0 ? (
          <EmptyState title={t('memory.injectionsEmpty')} hint={t('memory.injectionsHint')} />
        ) : (
          <ul className="rows">
            {injections.map((log) => {
              const scopes = log.scopes && log.scopes.length > 0 ? log.scopes : [log.scope];
              const target = log.target === 'group'
                ? t('memory.injectionTarget.group')
                : t('memory.injectionTarget.chat');
              return (
                <li className="row" key={log.id}>
                  <div className="row__main">
                    <span className="row__name">
                      {target}
                      {' · '}
                      {log.targetId}
                    </span>
                    <span className="row__meta">
                      {t('memory.injectionRecords', { n: log.recordIds.length })}
                      {' · '}
                      {t('memory.injectionTokens', { n: log.estimatedTokens })}
                      {' · '}
                      {scopes.map((s) => t(`memory.scope.${s}`)).join(' / ')}
                    </span>
                  </div>
                  <div className="row__side">
                    <span className="row__meta">{formatRelativeTime(log.at, now)}</span>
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
