// Remote access console projection. Surfaces exactly what the F5 security model
// promises: what is on, which devices are trusted, what they may do, and every
// action they attempted.
import type { AuditRecord, TrustedDevice, RemoteCapability } from '../../contracts/domain.ts';
import { REMOTE_CAPABILITIES } from '../../contracts/domain.ts';
import { t } from './i18n.ts';

export interface DeviceRow {
  id: string;
  label: string;
  pairedLabel: string;
  lastSeenLabel: string;
  grants: string[];
  revoked: boolean;
  risky: boolean;
}

export interface AuditRow {
  id: string;
  atLabel: string;
  deviceLabel: string;
  capabilityLabel: string;
  outcome: 'allowed' | 'denied';
  target: string;
  detail: string;
}

const CAPABILITY_LABEL: Record<string, string> = {
  'roster.read': 'remote.capability.roster.read',
  'group.read': 'remote.capability.group.read',
  'group.send': 'remote.capability.group.send',
  'approval.resolve': 'remote.capability.approval.resolve',
  'artifact.read': 'remote.capability.artifact.read',
  'screen.view': 'remote.capability.screen.view',
  'input.control': 'remote.capability.input.control',
  'device.pair': 'remote.capability.device.pair',
  'device.revoke': 'remote.capability.device.revoke',
  'session.handshake': 'remote.capability.session.handshake',
};

export function labelCapability(capability: string): string {
  const key = CAPABILITY_LABEL[capability];
  return key ? t(key) : capability;
}

// Risk rules the UI uses to warn: input control and screen viewing are elevated.
const ELEVATED: RemoteCapability[] = ['input.control', 'screen.view'];

export function isElevated(capability: string): boolean {
  return (ELEVATED as string[]).includes(capability);
}

export function projectDevices(
  devices: TrustedDevice[],
  now: number,
  formatRelative: (at: number, now: number) => string,
): DeviceRow[] {
  return devices.map((d) => ({
    id: d.id,
    label: d.label,
    pairedLabel: formatRelative(d.pairedAt, now),
    lastSeenLabel: formatRelative(d.lastSeenAt, now),
    grants: d.grants.map(labelCapability),
    revoked: d.revoked,
    risky: d.grants.some((g) => isElevated(g)),
  }));
}

export function projectAudit(
  records: AuditRecord[],
  devices: TrustedDevice[],
  formatRelative: (at: number, now: number) => string,
  now: number,
): AuditRow[] {
  const names = new Map(devices.map((d) => [d.id, d.label]));
  return records
    .slice()
    .sort((a, b) => b.at - a.at)
    .map((r) => ({
      id: r.id,
      atLabel: formatRelative(r.at, now),
      deviceLabel: names.get(r.deviceId) ?? r.deviceId,
      capabilityLabel: labelCapability(r.capability),
      outcome: r.outcome,
      target: r.target,
      detail: r.detail,
    }));
}

export interface RemoteConsoleModel {
  enabled: boolean;
  deviceCount: number;
  deniedCount: number;
  devices: DeviceRow[];
  audit: AuditRow[];
  headline: string;
  warning: string | null;
}

export function buildRemoteConsole(input: {
  enabled: boolean;
  devices: TrustedDevice[];
  audit: AuditRecord[];
  now: number;
  formatRelative: (at: number, now: number) => string;
  formatAllCapabilities?: () => string[];
}): RemoteConsoleModel {
  const rows = projectDevices(input.devices, input.now, input.formatRelative);
  const denied = input.audit.filter((a) => a.outcome === 'denied').length;
  const risky = rows.filter((r) => r.risky && !r.revoked);

  let headline: string;
  if (!input.enabled) headline = t('remote.headlineOff');
  else if (rows.length === 0) headline = t('remote.headlineUnpaired');
  else headline = t('remote.headlinePaired', { n: rows.length });

  let warning: string | null = null;
  if (denied > 0) warning = t('remote.deniedWarning', { n: denied });
  else if (risky.length > 0) warning = t('remote.elevatedWarning', { n: risky.length });

  return {
    enabled: input.enabled,
    deviceCount: rows.length,
    deniedCount: denied,
    devices: rows,
    audit: projectAudit(input.audit, input.devices, input.formatRelative, input.now),
    headline,
    warning,
  };
}

export function grantableCapabilities(): string[] {
  return [...REMOTE_CAPABILITIES].map(labelCapability);
}
