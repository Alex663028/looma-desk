import React from 'react';
import type { Agent, Group, Skill, SkillBinding } from '../../contracts/domain.ts';
import { Badge, Button, Card, EmptyState, Field } from '../components/primitives.tsx';
import { formatRelativeTime, truncate } from '../view-model/format.ts';
import { t } from '../view-model/i18n.ts';
import { performAction, type ActionResult } from '../view-model/action-feedback.ts';

const TEMPLATE = `---
name: meeting-notes
description: 把原始转写整理成结构化会议记录
version: 1.0.0
triggers: [transcript, meeting]
inputs: [text]
scope: agent
license: MIT
---
# 指令
读取转写内容，输出摘要、决定事项和待办。`;

type SkillScope = 'global' | 'agent' | 'group';

export function SkillsPanel({
  skills,
  bindings,
  agents,
  groups,
  now,
  busy,
  onInstall,
  onBind,
  onUnbind,
  onSetEnabled,
  onRemove,
}: {
  skills: Skill[];
  bindings: SkillBinding[];
  agents: Agent[];
  groups: Group[];
  now: number;
  busy: boolean;
  onInstall: (document: string, source: string) => void | Promise<ActionResult>;
  onBind: (scope: SkillScope, ownerId: string | null, skillId: string) => void | Promise<ActionResult>;
  onUnbind: (scope: SkillScope, ownerId: string | null, skillId: string) => void | Promise<ActionResult>;
  onSetEnabled: (skillId: string, enabled: boolean) => void | Promise<ActionResult>;
  onRemove: (skillId: string) => void | Promise<ActionResult>;
}): React.ReactElement {
  const [document, setDocument] = React.useState(TEMPLATE);
  const [error, setError] = React.useState<string | null>(null);
  const [installing, setInstalling] = React.useState(false);
  const [scope, setScope] = React.useState<SkillScope>('global');
  const [skillId, setSkillId] = React.useState('');
  const [ownerId, setOwnerId] = React.useState('');
  const chosenSkill = skillId || skills[0]?.id || '';
  const ownerChoices = scope === 'agent' ? agents : scope === 'group' ? groups : [];
  const chosenOwner = ownerId || ownerChoices[0]?.id || '';

  async function install(): Promise<void> {
    if (installing) return;
    setError(null);
    setInstalling(true);
    try {
      await performAction(() => onInstall(document, 'local://paste'), () => {}, setError);
    } finally {
      setInstalling(false);
    }
  }

  function ownerName(binding: SkillBinding): string {
    if (binding.scope === 'global') return t('skills.scopeGlobal');
    if (binding.scope === 'agent') return agents.find((a) => a.id === binding.ownerId)?.displayName ?? binding.ownerId;
    return groups.find((g) => g.id === binding.ownerId)?.title ?? binding.ownerId;
  }

  async function run(action: () => void | Promise<ActionResult>): Promise<void> {
    setError(null);
    await performAction(action, () => {}, setError);
  }

  return (
    <div className="panel">
      <Card
        title={t('skills.title')}
        meta={<span>{t('skills.enabledCount', { n: skills.filter((s) => s.enabled).length })}</span>}
      >
        {skills.length === 0 ? (
          <EmptyState title={t('skills.empty.title')} hint={t('skills.empty.hint')} />
        ) : (
          <ul className="rows">
            {skills.map((s) => (
              <li className="row" key={s.id}>
                <div className="row__main">
                  <span className="row__name">
                    {s.frontmatter.name} <Badge tone="muted">v{s.frontmatter.version}</Badge>
                  </span>
                  <span className="row__sub">{truncate(s.frontmatter.description, 90)}</span>
                  <span className="row__meta">
                    {t('skills.scope')}: {s.frontmatter.scope} · {t('skills.versionCount', { n: s.versions.length })} · {s.frontmatter.license}
                  </span>
                </div>
                <div className="row__side">
                  <Badge tone={s.enabled ? 'active' : 'muted'}>
                    {s.enabled ? t('skills.enabled') : t('skills.disabled')}
                  </Badge>
                  <Button
                    disabled={busy}
                    onClick={() => { void run(() => onSetEnabled(s.id, !s.enabled)); }}
                  >
                    {s.enabled ? t('skills.disable') : t('skills.enable')}
                  </Button>
                  <Button
                    variant="danger"
                    disabled={busy}
                    onClick={() => { void run(() => onRemove(s.id)); }}
                  >
                    {t('skills.remove')}
                  </Button>
                  <span className="row__meta">{formatRelativeTime(s.installedAt, now)}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card
        title={t('skills.bindings')}
        meta={<span>{bindings.reduce((n, b) => n + b.skillIds.length, 0)}</span>}
      >
        {bindings.length === 0 ? (
          <EmptyState title={t('skills.empty.hint')} hint={t('skills.empty.hint')} />
        ) : (
          <ul className="rows">
            {bindings.flatMap((binding) => binding.skillIds.map((id) => (
              <li className="row" key={`${binding.scope}::${binding.ownerId}::${id}`}>
                <div className="row__main">
                  <span className="row__name">
                    {skills.find((s) => s.id === id)?.frontmatter.name ?? id}
                  </span>
                  <span className="row__sub">
                    {t('skills.bindScope')}: {ownerName(binding)}
                  </span>
                </div>
                <div className="row__side">
                  <Button
                    disabled={busy}
                    onClick={() => {
                      void run(() => onUnbind(
                        binding.scope,
                        binding.scope === 'global' ? null : binding.ownerId,
                        id,
                      ));
                    }}
                  >
                    {t('skills.unbind')}
                  </Button>
                </div>
              </li>
            )))}
          </ul>
        )}
        {skills.length > 0 && (
          <form
            className="form form--inline"
            onSubmit={(e) => {
              e.preventDefault();
              void run(() => onBind(scope, scope === 'global' ? null : chosenOwner, chosenSkill));
            }}
          >
            <Field label={t('skills.bind')}>
              <select
                className="input input--compact"
                value={chosenSkill}
                onChange={(e) => setSkillId(e.target.value)}
              >
                {skills.map((s) => (
                  <option key={s.id} value={s.id}>{s.frontmatter.name}</option>
                ))}
              </select>
            </Field>
            <Field label={t('skills.bindScope')}>
              <select
                className="input input--compact"
                value={scope}
                onChange={(e) => {
                  const next = e.target.value as SkillScope;
                  setScope(next);
                  setOwnerId('');
                }}
              >
                <option value="global">{t('skills.scopeGlobal')}</option>
                <option value="agent">{t('skills.scopeAgent')}</option>
                <option value="group">{t('skills.scopeGroup')}</option>
              </select>
            </Field>
            {scope !== 'global' && (
              <Field label={t('skills.bindOwner')}>
                <select
                  className="input input--compact"
                  value={chosenOwner}
                  onChange={(e) => setOwnerId(e.target.value)}
                >
                  {ownerChoices.length === 0 && <option value="">—</option>}
                  {ownerChoices.map((owner) => (
                    <option key={owner.id} value={owner.id}>
                      {'displayName' in owner ? owner.displayName : owner.title}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <Button
              variant="primary"
              type="submit"
              disabled={busy || !chosenSkill || (scope !== 'global' && !chosenOwner)}
            >
              {t('skills.bind')}
            </Button>
          </form>
        )}
      </Card>

      <Card title={t('skills.install')}>
        <Field label={t('skills.document')} hint={t('skills.documentHint')}>
          <textarea
            className="input input--code"
            value={document}
            onChange={(e) => setDocument(e.target.value)}
            rows={14}
            spellCheck={false}
          />
        </Field>
        {error && <p className="hint hint--danger">{error}</p>}
        <Button variant="primary" disabled={busy || installing || document.trim().length === 0} onClick={() => { void install(); }}>
          {busy || installing ? t('common.installing') : t('skills.install')}
        </Button>
      </Card>
    </div>
  );
}
