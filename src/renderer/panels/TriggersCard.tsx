// Triggers in the interface: the schedule, the webhook, and the secret shown once.
//
// This lives in Settings rather than beside the composer because a trigger is
// configured once and then runs on its own; it is not part of writing a message. The
// card shows the two facts a person actually needs: when it will next run, and why it
// stopped running if it did.
import React from 'react';
import type { Group, Identifier, Trigger } from '../../contracts/domain.ts';
import { Badge, Button, Card, EmptyState, Field } from '../components/primitives.tsx';
import { formatRelativeTime, truncate } from '../view-model/format.ts';
import { t } from '../view-model/i18n.ts';

export interface CreateTriggerInput {
  groupId: Identifier;
  prompt: string;
  kind: 'interval' | 'webhook';
  intervalMs?: number;
}

export interface CreateTriggerResult {
  ok: boolean;
  /** the webhook secret, in the clear, only on the reply that created it */
  secret: string | null;
  hookPath: string;
  detail: string;
}

const MIN_MINUTES = 1;
const MAX_MINUTES = 24 * 60;

export function TriggersCard({
  groups,
  triggers,
  busy,
  error,
  now,
  onCreate,
  onSetEnabled,
  onRemove,
  onRun,
}: {
  groups: Group[];
  triggers: Trigger[];
  busy: boolean;
  error: string | null;
  now: number;
  onCreate: (input: CreateTriggerInput) => Promise<CreateTriggerResult>;
  onSetEnabled: (triggerId: Identifier, enabled: boolean) => Promise<void>;
  onRemove: (triggerId: Identifier) => Promise<void>;
  onRun: (triggerId: Identifier) => Promise<void>;
}): React.ReactElement {
  const [groupId, setGroupId] = React.useState<Identifier>(groups[0]?.id ?? '');
  const [kind, setKind] = React.useState<'interval' | 'webhook'>('interval');
  const [prompt, setPrompt] = React.useState('');
  const [minutes, setMinutes] = React.useState('60');
  const [creating, setCreating] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);
  // A secret that has been shown once cannot be shown again: the host keeps a digest.
  const [revealed, setRevealed] = React.useState<{ secret: string; url: string } | null>(null);
  const [copied, setCopied] = React.useState(false);
  const [runningId, setRunningId] = React.useState<Identifier | null>(null);

  // The list of conversations arrives after the first render, so the form's default
  // is filled in when it becomes available rather than staying empty.
  React.useEffect(() => {
    if (!groupId && groups.length > 0) setGroupId(groups[0]!.id);
  }, [groups, groupId]);

  const minutesNumber = Number(minutes);
  const minutesValid = Number.isFinite(minutesNumber)
    && minutesNumber >= MIN_MINUTES && minutesNumber <= MAX_MINUTES;

  async function create(): Promise<void> {
    if (creating || !groupId || !prompt.trim()) return;
    if (kind === 'interval' && !minutesValid) {
      setFormError(t('triggers.intervalInvalid', { min: MIN_MINUTES, max: MAX_MINUTES }));
      return;
    }
    setFormError(null);
    setCreating(true);
    try {
      const result = await onCreate({
        groupId,
        prompt: prompt.trim(),
        kind,
        ...(kind === 'interval' ? { intervalMs: Math.round(minutesNumber * 60_000) } : {}),
      });
      if (!result.ok) {
        setFormError(result.detail);
        return;
      }
      setPrompt('');
      setCopied(false);
      setRevealed(result.secret === null
        ? null
        : {
          secret: result.secret,
          url: `${typeof window === 'undefined' ? '' : window.location.origin}${result.hookPath}`,
        });
    } finally {
      setCreating(false);
    }
  }

  async function copySecret(): Promise<void> {
    if (!revealed) return;
    try {
      await navigator.clipboard?.writeText(revealed.secret);
      setCopied(true);
    } catch {
      // A blocked clipboard leaves the value visible to copy by hand.
    }
  }

  async function run(triggerId: Identifier): Promise<void> {
    if (runningId !== null) return;
    setRunningId(triggerId);
    try {
      await onRun(triggerId);
    } finally {
      setRunningId(null);
    }
  }

  const groupName = (id: Identifier): string =>
    groups.find((g) => g.id === id)?.title ?? t('triggers.unknownGroup');

  return (
    <>
      <Card title={t('triggers.title')} meta={<span>{triggers.length}</span>}>
        <p className="hint">{t('triggers.hint')}</p>
        {groups.length === 0 ? (
          <EmptyState title={t('triggers.noGroups.title')} hint={t('triggers.noGroups.hint')} />
        ) : (
          <>
            <Field label={t('triggers.group')}>
              <select className="input" value={groupId} onChange={(e) => setGroupId(e.target.value)}>
                {groups.map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}
              </select>
            </Field>
            <Field label={t('triggers.kind')}>
              <select
                className="input"
                value={kind}
                onChange={(e) => setKind(e.target.value === 'webhook' ? 'webhook' : 'interval')}
              >
                <option value="interval">{t('triggers.kind.interval')}</option>
                <option value="webhook">{t('triggers.kind.webhook')}</option>
              </select>
            </Field>
            {kind === 'interval' && (
              <Field label={t('triggers.interval')} hint={t('triggers.intervalHint')}>
                <input
                  className="input"
                  type="number"
                  min={MIN_MINUTES}
                  max={MAX_MINUTES}
                  value={minutes}
                  onChange={(e) => setMinutes(e.target.value)}
                />
              </Field>
            )}
            <Field label={t('triggers.prompt')} hint={t('triggers.promptHint')}>
              <textarea
                className="input input--area"
                rows={3}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder={t('triggers.promptPlaceholder')}
              />
            </Field>
            {(formError ?? error) && (
              <p className="hint hint--danger" role="alert">{formError ?? error}</p>
            )}
            <div className="toolbar">
              <Button
                variant="primary"
                disabled={creating || busy || !prompt.trim() || (kind === 'interval' && !minutesValid)}
                onClick={() => { void create(); }}
              >
                {creating ? t('common.saving') : t('triggers.create')}
              </Button>
            </div>

            {revealed && (
              <div className="banner banner--info">
                <div>
                  <strong>{t('triggers.secretTitle')}</strong>
                  <p className="hint">{t('triggers.secretHint')}</p>
                  <p className="mono">{revealed.url}</p>
                  <p className="mono">{t('triggers.secretValue', { secret: revealed.secret })}</p>
                </div>
                <Button variant="ghost" onClick={() => { void copySecret(); }}>
                  {copied ? t('common.copied') : t('triggers.copySecret')}
                </Button>
              </div>
            )}
          </>
        )}
      </Card>

      {triggers.length > 0 && (
        <Card title={t('triggers.list')}>
          <ul className="rows">
            {triggers.map((trigger) => (
              <li className="row" key={trigger.id}>
                <div className="row__main">
                  <span className="row__name">{truncate(trigger.prompt, 120)}</span>
                  <span className="row__meta">
                    {groupName(trigger.groupId)}
                    {' · '}
                    {trigger.kind === 'interval'
                      ? t('triggers.intervalEvery', { minutes: Math.round((trigger.intervalMs ?? 0) / 60_000) })
                      : t('triggers.kind.webhook')}
                    {' · '}
                    {trigger.nextRunAt === null
                      ? t('triggers.notScheduled')
                      : t('triggers.next', { time: formatRelativeTime(trigger.nextRunAt, now) })}
                    {' · '}
                    {t('triggers.runs', { n: trigger.runs })}
                  </span>
                  {trigger.lastError && (
                    <span className="row__meta hint--danger">{trigger.lastError}</span>
                  )}
                </div>
                <div className="row__side">
                  <Badge tone={trigger.enabled ? 'active' : 'attention'}>
                    {trigger.enabled ? t('common.enabled') : t('triggers.paused')}
                  </Badge>
                  <Button
                    disabled={runningId !== null || !trigger.enabled}
                    title={t('triggers.runHint')}
                    onClick={() => { void run(trigger.id); }}
                  >
                    {runningId === trigger.id ? t('triggers.running') : t('triggers.run')}
                  </Button>
                  <Button variant="ghost" onClick={() => { void onSetEnabled(trigger.id, !trigger.enabled); }}>
                    {trigger.enabled ? t('common.disable') : t('common.enable')}
                  </Button>
                  <Button variant="ghost" onClick={() => { void onRemove(trigger.id); }}>
                    {t('common.delete')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}
