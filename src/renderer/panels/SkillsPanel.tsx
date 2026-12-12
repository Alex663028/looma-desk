import React from 'react';
import type { Skill } from '../../contracts/domain.ts';
import { Badge, Button, Card, EmptyState, Field } from '../components/primitives.tsx';
import { formatRelativeTime, truncate } from '../view-model/format.ts';
import { t } from '../view-model/i18n.ts';
import { performAction } from '../view-model/action-feedback.ts';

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

export function SkillsPanel({
  skills,
  now,
  busy,
  onInstall,
}: {
  skills: Skill[];
  now: number;
  busy: boolean;
  onInstall: (document: string, source: string) => void | Promise<unknown>;
}): React.ReactElement {
  const [document, setDocument] = React.useState(TEMPLATE);
  const [error, setError] = React.useState<string | null>(null);
  const [installing, setInstalling] = React.useState(false);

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
                  <span className="row__meta">{formatRelativeTime(s.installedAt, now)}</span>
                </div>
              </li>
            ))}
          </ul>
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
