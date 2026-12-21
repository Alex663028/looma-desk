import React from 'react';
import type { Agent, AgentModelBinding, Identifier, RateWindow } from '../../contracts/domain.ts';
import type { ActionResult } from '../view-model/action-feedback.ts';
import { ProvidersCard } from './models/ProvidersCard.tsx';
import { RateWindowsCard } from './models/RateWindowsCard.tsx';
import { AddProviderForm } from './models/AddProviderForm.tsx';
import { BindingsCard } from './models/BindingsCard.tsx';
import type {
  AddProviderOutcome,
  DiscoveredModels,
  ModelRow,
  PresetRow,
  ProviderRow,
} from './models/model-types.ts';

export type {
  AddProviderOutcome,
  DiscoveredModels,
  ModelRow,
  PresetRow,
  ProviderRow,
} from './models/model-types.ts';
export {
  CUSTOM_PRESET_ID,
  deriveLabel,
  looksLoopback,
  newPendingCredentialRef,
} from './models/model-types.ts';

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
  rateWindows,
  rateWindowsAt,
  onAddProvider,
  onRemoveProvider,
  onAddModel,
  onAddModels,
  onRemoveModel,
  onSetKey,
  onClearKey,
  onTest,
  onTestDraft,
  onBind,
  onBindFallback,
  onDiscover,
}: {
  providers: ProviderRow[];
  models: ModelRow[];
  presets: PresetRow[];
  agents: Agent[];
  bindings: Record<Identifier, AgentModelBinding>;
  busy: boolean;
  testResult: { ok: boolean; detail: string } | null;
  credentialStatus: { refs: string[]; persistent: boolean } | null;
  /** providers currently inside their own "not before" window, soonest first */
  rateWindows: RateWindow[];
  /** the host's clock when the list was read; 0 before the first read */
  rateWindowsAt: number;
  onAddProvider: (input: { label: string; protocol: string; baseUrl: string; credentialRef: string | null; local: boolean }) => Promise<AddProviderOutcome>;
  onRemoveProvider: (id: Identifier) => void;
  onAddModel: (providerId: Identifier, model: string) => void | Promise<unknown>;
  onAddModels: (providerId: Identifier, models: string[]) => Promise<ActionResult>;
  onRemoveModel: (providerId: Identifier, model: string) => void;
  onSetKey: (ref: string, secret: string) => void | Promise<unknown>;
  onClearKey: (ref: string) => void;
  onTest: (providerId: Identifier, model: string) => void;
  /** Tests a form draft (URL + key, nothing saved) with one short request. */
  onTestDraft: (input: {
    baseUrl: string; apiKey?: string; credentialRef?: string | null;
    protocol?: string; model: string;
  }) => Promise<{ ok: boolean; detail: string }>;
  onBind: (agentId: Identifier, providerId: Identifier | null, model: string | null) => void;
  /** Sets the second model tried when the primary fails; nulls clear it. */
  onBindFallback: (agentId: Identifier, providerId: Identifier | null, model: string | null) => void;
  onDiscover: (input: {
    baseUrl?: string; apiKey?: string; credentialRef?: string | null;
    providerId?: Identifier; protocol?: string;
  }) => Promise<DiscoveredModels>;
}): React.ReactElement {
  return (
    <div className="panel">
      <ProvidersCard
        providers={providers}
        models={models}
        busy={busy}
        testResult={testResult}
        credentialStatus={credentialStatus}
        onRemoveProvider={onRemoveProvider}
        onAddModel={onAddModel}
        onTest={onTest}
        onDiscover={onDiscover}
      />

      <RateWindowsCard
        providers={providers}
        rateWindows={rateWindows}
        rateWindowsAt={rateWindowsAt}
      />

      <AddProviderForm
        presets={presets}
        busy={busy}
        credentialStatus={credentialStatus}
        onAddProvider={onAddProvider}
        onAddModels={onAddModels}
        onSetKey={onSetKey}
        onClearKey={onClearKey}
        onTestDraft={onTestDraft}
        onDiscover={onDiscover}
      />

      <BindingsCard
        models={models}
        agents={agents}
        bindings={bindings}
        onBind={onBind}
        onBindFallback={onBindFallback}
      />
    </div>
  );
}
