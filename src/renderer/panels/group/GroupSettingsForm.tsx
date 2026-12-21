import React from 'react';
import type { Group, Identifier } from '../../../contracts/domain.ts';
import { Button } from '../../components/primitives.tsx';
import { t } from '../../view-model/i18n.ts';

export interface GroupSettingsFormProps {
  group: Group;
  names: Record<Identifier, string>;
  onUpdateGroup: (groupId: Identifier, patch: {
    turnPolicy?: Partial<Group['turnPolicy']>;
    contextWindow?: Group['contextWindow'];
    recentLimit?: number;
  }) => Promise<void>;
  onClose: () => void;
  onSavingChange: (saving: boolean) => void;
}

export function GroupSettingsForm({
  group,
  names,
  onUpdateGroup,
  onClose,
  onSavingChange,
}: GroupSettingsFormProps): React.ReactElement {
  const [policyKind, setPolicyKind] = React.useState<Group['turnPolicy']['kind']>(group.turnPolicy.kind);
  const [hostAgentId, setHostAgentId] = React.useState(group.turnPolicy.hostAgentId ?? '');
  const [maxTurns, setMaxTurns] = React.useState(String(group.turnPolicy.maxTurnsPerRound));
  const [maxRelayDepth, setMaxRelayDepth] = React.useState(String(group.turnPolicy.maxRelayDepth));
  const [contextWindow, setContextWindow] = React.useState<Group['contextWindow']>(group.contextWindow);
  const [recentLimit, setRecentLimit] = React.useState(String(group.recentLimit));
  const [settingsError, setSettingsError] = React.useState<string | null>(null);
  const [settingsSaving, setSettingsSaving] = React.useState(false);

  async function saveSettings(): Promise<void> {
    const turns = Number(maxTurns);
    const depth = Number(maxRelayDepth);
    const recent = Number(recentLimit);
    if (!Number.isInteger(turns) || turns < 1 || !Number.isInteger(depth) || depth < 0 || !Number.isInteger(recent) || recent < 1) {
      setSettingsError(t('groups.settingsFail'));
      return;
    }
    setSettingsError(null);
    setSettingsSaving(true);
    onSavingChange(true);
    try {
      await onUpdateGroup(group.id, {
        turnPolicy: {
          kind: policyKind,
          hostAgentId: policyKind === 'host' ? (hostAgentId || group.members[0]?.agentId || null) : null,
          maxTurnsPerRound: turns,
          maxRelayDepth: depth,
        },
        contextWindow,
        recentLimit: recent,
      });
      onClose();
    } catch (e) {
      setSettingsError(e instanceof Error ? e.message : String(e));
    } finally {
      setSettingsSaving(false);
      onSavingChange(false);
    }
  }

  return (
    <form
      className="form form--inline"
      onSubmit={(e) => { e.preventDefault(); void saveSettings(); }}
    >
      <label className="field">
        <span>{t('groups.turnPolicy')}</span>
        <select
          className="input input--compact"
          value={policyKind}
          onChange={(e) => setPolicyKind(e.target.value as Group['turnPolicy']['kind'])}
        >
          <option value="round-robin">{t('groups.policy.round-robin')}</option>
          <option value="mention">{t('groups.policy.mention')}</option>
          <option value="host">{t('groups.policy.host')}</option>
          <option value="relay">{t('groups.policy.relay')}</option>
        </select>
      </label>
      {policyKind === 'host' && (
        <label className="field">
          <span>{t('groups.policyHost')}</span>
          <select
            className="input input--compact"
            value={hostAgentId}
            onChange={(e) => setHostAgentId(e.target.value)}
          >
            <option value="">{t('groups.hostDefault')}</option>
            {group.members.map((member) => (
              <option key={member.agentId} value={member.agentId}>{names[member.agentId] ?? member.agentId}</option>
            ))}
          </select>
        </label>
      )}
      <label className="field">
        <span>{t('groups.maxTurnsPerRound')}</span>
        <input className="input input--compact" value={maxTurns} onChange={(e) => setMaxTurns(e.target.value)} inputMode="numeric" />
      </label>
      <label className="field">
        <span>{t('groups.maxRelayDepth')}</span>
        <input className="input input--compact" value={maxRelayDepth} onChange={(e) => setMaxRelayDepth(e.target.value)} inputMode="numeric" />
      </label>
      <label className="field">
        <span>{t('groups.contextWindow')}</span>
        <select
          className="input input--compact"
          value={contextWindow}
          onChange={(e) => setContextWindow(e.target.value as Group['contextWindow'])}
        >
          <option value="all">{t('groups.context.all')}</option>
          <option value="recent">{t('groups.context.recent')}</option>
          <option value="mentions-only">{t('groups.context.mentions-only')}</option>
        </select>
      </label>
      {contextWindow === 'recent' && (
        <label className="field">
          <span>{t('groups.recentLimit')}</span>
          <input className="input input--compact" value={recentLimit} onChange={(e) => setRecentLimit(e.target.value)} inputMode="numeric" />
        </label>
      )}
      <Button variant="primary" type="submit" disabled={settingsSaving}>
        {t('groups.settingsSave')}
      </Button>
      <Button type="button" onClick={onClose}>
        {t('groups.budgetCancel')}
      </Button>
      {settingsError && <p className="hint hint--danger">{settingsError}</p>}
    </form>
  );
}
