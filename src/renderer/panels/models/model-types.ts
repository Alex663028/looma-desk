import { t } from '../../view-model/i18n.ts';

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
export const CUSTOM_PRESET_ID = 'custom';

export function looksLoopback(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/** A name for a provider the person did not name: the endpoint's host. */
export function deriveLabel(url: string): string {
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
export function newPendingCredentialRef(): string {
  const uuid = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `provider-draft:${uuid}`;
}
