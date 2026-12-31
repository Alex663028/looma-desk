// Channel policy: what a channel is allowed to receive, and whether a successful
// dispatch has to persist the SQLite snapshot afterwards.
//
// Both tables are typed as complete records over `IpcChannel`, so adding a channel
// to the contract without classifying it fails the typecheck instead of silently
// inheriting "read-only" or "no payload". A test asserts the same partition at
// runtime, so a cast cannot hide a missing entry either.
import { IPC_CHANNELS, type IpcChannel } from '../contracts/ipc.ts';

/**
 * `save` means the channel changes state held in SQLite and dispatch() must commit
 * (the catalog channels count: listing/installing can create the roster agent for
 * an installed package, and removing clears its marker)
 * the snapshot before reporting success. `none` covers reads and channels that own
 * their own persistence (credentials file, toolchain settings, disk-installed
 * catalogs) or only touch in-memory, expiring state (live remote grants).
 */
export type ChannelPersistence = 'save' | 'none';

export const CHANNEL_PERSISTENCE: Readonly<Record<IpcChannel, ChannelPersistence>> = {
  [IPC_CHANNELS.appInfo]: 'none',
  [IPC_CHANNELS.agentList]: 'none',
  [IPC_CHANNELS.agentActivity]: 'none',
  [IPC_CHANNELS.agentStatus]: 'none',
  [IPC_CHANNELS.agentCreate]: 'save',
  [IPC_CHANNELS.agentUpdate]: 'save',
  [IPC_CHANNELS.agentDuplicate]: 'save',
  [IPC_CHANNELS.agentArchive]: 'save',
  [IPC_CHANNELS.agentRemove]: 'save',
  [IPC_CHANNELS.agentExport]: 'none',
  [IPC_CHANNELS.agentImport]: 'save',
  [IPC_CHANNELS.agentTransition]: 'save',
  [IPC_CHANNELS.groupList]: 'none',
  [IPC_CHANNELS.groupCreate]: 'save',
  [IPC_CHANNELS.groupUpdate]: 'save',
  [IPC_CHANNELS.groupHistory]: 'none',
  [IPC_CHANNELS.groupSubmit]: 'save',
  [IPC_CHANNELS.groupRunRound]: 'save',
  [IPC_CHANNELS.groupStop]: 'none',
  [IPC_CHANNELS.groupUpdateBudget]: 'save',
  [IPC_CHANNELS.groupStream]: 'none',
  [IPC_CHANNELS.skillList]: 'none',
  [IPC_CHANNELS.skillInstall]: 'save',
  [IPC_CHANNELS.skillBindings]: 'none',
  [IPC_CHANNELS.skillBind]: 'save',
  [IPC_CHANNELS.skillUnbind]: 'save',
  [IPC_CHANNELS.skillEnable]: 'save',
  [IPC_CHANNELS.skillRemove]: 'save',
  [IPC_CHANNELS.memoryList]: 'none',
  [IPC_CHANNELS.memoryWrite]: 'save',
  [IPC_CHANNELS.memoryForget]: 'save',
  [IPC_CHANNELS.memoryEdit]: 'save',
  [IPC_CHANNELS.memoryClear]: 'save',
  [IPC_CHANNELS.memoryExport]: 'none',
  [IPC_CHANNELS.memoryInjections]: 'none',
  [IPC_CHANNELS.usageSummary]: 'none',
  [IPC_CHANNELS.remoteStatus]: 'none',
  [IPC_CHANNELS.remotePair]: 'save',
  [IPC_CHANNELS.remoteRevoke]: 'save',
  [IPC_CHANNELS.remoteAudit]: 'none',
  [IPC_CHANNELS.remoteDevices]: 'none',
  [IPC_CHANNELS.remoteGrant]: 'none',
  [IPC_CHANNELS.remoteStart]: 'none',
  [IPC_CHANNELS.remotePairingQr]: 'none',
  [IPC_CHANNELS.remoteStop]: 'none',
  [IPC_CHANNELS.providerList]: 'none',
  [IPC_CHANNELS.providerAdd]: 'save',
  [IPC_CHANNELS.providerRemove]: 'save',
  [IPC_CHANNELS.providerTest]: 'none',
  [IPC_CHANNELS.modelList]: 'none',
  [IPC_CHANNELS.modelAdd]: 'save',
  [IPC_CHANNELS.modelRemove]: 'save',
  [IPC_CHANNELS.modelDiscover]: 'none',
  [IPC_CHANNELS.modelRateWindows]: 'none',
  [IPC_CHANNELS.credentialStatus]: 'none',
  [IPC_CHANNELS.credentialSet]: 'none',
  [IPC_CHANNELS.credentialClear]: 'none',
  [IPC_CHANNELS.agentBindModel]: 'save',
  [IPC_CHANNELS.agentBindFallback]: 'save',
  [IPC_CHANNELS.agentBindings]: 'none',
  [IPC_CHANNELS.taskList]: 'none',
  [IPC_CHANNELS.taskCreate]: 'save',
  [IPC_CHANNELS.taskUpdate]: 'save',
  [IPC_CHANNELS.taskRemove]: 'save',
  [IPC_CHANNELS.taskDispatch]: 'save',
  [IPC_CHANNELS.taskRun]: 'save',
  [IPC_CHANNELS.taskComplete]: 'save',
  [IPC_CHANNELS.taskBlock]: 'save',
  [IPC_CHANNELS.taskUnblock]: 'save',
  [IPC_CHANNELS.taskDispatches]: 'none',
  [IPC_CHANNELS.triggerList]: 'none',
  [IPC_CHANNELS.triggerCreate]: 'save',
  [IPC_CHANNELS.triggerUpdate]: 'save',
  [IPC_CHANNELS.triggerRemove]: 'save',
  [IPC_CHANNELS.triggerRun]: 'save',
  [IPC_CHANNELS.modelPresets]: 'none',
  [IPC_CHANNELS.worktreeList]: 'none',
  [IPC_CHANNELS.worktreeCreate]: 'save',
  [IPC_CHANNELS.worktreeRemove]: 'save',
  [IPC_CHANNELS.worktreeStatus]: 'none',
  [IPC_CHANNELS.worktreeDiff]: 'none',
  [IPC_CHANNELS.pluginList]: 'none',
  [IPC_CHANNELS.pluginInstall]: 'save',
  [IPC_CHANNELS.pluginEnable]: 'save',
  [IPC_CHANNELS.pluginSetSandbox]: 'save',
  [IPC_CHANNELS.pluginRemove]: 'save',
  [IPC_CHANNELS.pluginBind]: 'save',
  [IPC_CHANNELS.mcpList]: 'none',
  [IPC_CHANNELS.mcpAudit]: 'none',
  [IPC_CHANNELS.mcpApprovals]: 'none',
  [IPC_CHANNELS.mcpApprovalDecide]: 'none',
  [IPC_CHANNELS.mcpInstall]: 'save',
  [IPC_CHANNELS.mcpEnable]: 'save',
  [IPC_CHANNELS.mcpSetSandbox]: 'save',
  [IPC_CHANNELS.mcpRemove]: 'save',
  [IPC_CHANNELS.mcpTools]: 'none',
  [IPC_CHANNELS.mcpCall]: 'save',
  [IPC_CHANNELS.mcpProbe]: 'none',
  [IPC_CHANNELS.agentCatalogList]: 'save',
  [IPC_CHANNELS.agentCatalogInstall]: 'save',
  [IPC_CHANNELS.agentCatalogUpdate]: 'none',
  [IPC_CHANNELS.agentCatalogRemove]: 'save',
  [IPC_CHANNELS.agentCatalogPlan]: 'none',
  [IPC_CHANNELS.agentCatalogPreflight]: 'none',
  [IPC_CHANNELS.runtimeStatus]: 'none',
  [IPC_CHANNELS.runtimeInstall]: 'none',
  [IPC_CHANNELS.runtimeRemove]: 'none',
  [IPC_CHANNELS.toolchainStatus]: 'none',
  [IPC_CHANNELS.toolchainSetDirs]: 'none',
  [IPC_CHANNELS.backupExport]: 'none',
  // Update state and its settings file are owned by the update service, not SQLite.
  [IPC_CHANNELS.updateStatus]: 'none',
  [IPC_CHANNELS.updateCheck]: 'none',
  [IPC_CHANNELS.updateDownload]: 'none',
  [IPC_CHANNELS.updateInstall]: 'none',
  [IPC_CHANNELS.updateSetAutoCheck]: 'none',
  // Window state lives in the desktop shell, never in SQLite.
  [IPC_CHANNELS.desktopWindow]: 'none',
};

/** Channels whose success must be followed by a snapshot save before returning. */
export const CHANNELS_REQUIRING_SAVE: ReadonlySet<IpcChannel> = new Set(
  (Object.keys(CHANNEL_PERSISTENCE) as IpcChannel[]).filter((channel) => CHANNEL_PERSISTENCE[channel] === 'save'),
);

/** Channels that only read state; exported so the partition can be asserted. */
export const READ_ONLY_CHANNELS: ReadonlySet<IpcChannel> = new Set(
  (Object.keys(CHANNEL_PERSISTENCE) as IpcChannel[]).filter((channel) => CHANNEL_PERSISTENCE[channel] === 'none'),
);

/**
 * What shape a channel's payload takes:
 * - `none`: the request carries no payload (an absent or null value is accepted);
 * - `optional`: an object or nothing at all (filters, limits);
 * - `required`: a plain JSON object; null, primitives and arrays are refused.
 */
export type ChannelPayloadKind = 'none' | 'optional' | 'required';

export const CHANNEL_PAYLOAD_KIND: Readonly<Record<IpcChannel, ChannelPayloadKind>> = {
  [IPC_CHANNELS.appInfo]: 'none',
  [IPC_CHANNELS.agentList]: 'none',
  [IPC_CHANNELS.agentActivity]: 'none',
  [IPC_CHANNELS.agentStatus]: 'none',
  [IPC_CHANNELS.agentCreate]: 'required',
  [IPC_CHANNELS.agentUpdate]: 'required',
  [IPC_CHANNELS.agentDuplicate]: 'required',
  [IPC_CHANNELS.agentArchive]: 'required',
  [IPC_CHANNELS.agentRemove]: 'required',
  [IPC_CHANNELS.agentExport]: 'none',
  [IPC_CHANNELS.agentImport]: 'required',
  [IPC_CHANNELS.agentTransition]: 'required',
  [IPC_CHANNELS.groupList]: 'none',
  [IPC_CHANNELS.groupCreate]: 'required',
  [IPC_CHANNELS.groupUpdate]: 'required',
  [IPC_CHANNELS.groupHistory]: 'required',
  [IPC_CHANNELS.groupSubmit]: 'required',
  [IPC_CHANNELS.groupRunRound]: 'required',
  [IPC_CHANNELS.groupStop]: 'required',
  [IPC_CHANNELS.groupUpdateBudget]: 'required',
  [IPC_CHANNELS.groupStream]: 'required',
  [IPC_CHANNELS.skillList]: 'none',
  [IPC_CHANNELS.skillInstall]: 'required',
  [IPC_CHANNELS.skillBindings]: 'none',
  [IPC_CHANNELS.skillBind]: 'required',
  [IPC_CHANNELS.skillUnbind]: 'required',
  [IPC_CHANNELS.skillEnable]: 'required',
  [IPC_CHANNELS.skillRemove]: 'required',
  [IPC_CHANNELS.memoryList]: 'none',
  [IPC_CHANNELS.memoryWrite]: 'required',
  [IPC_CHANNELS.memoryForget]: 'required',
  [IPC_CHANNELS.memoryEdit]: 'required',
  [IPC_CHANNELS.memoryClear]: 'optional',
  [IPC_CHANNELS.memoryExport]: 'none',
  [IPC_CHANNELS.memoryInjections]: 'optional',
  [IPC_CHANNELS.usageSummary]: 'none',
  [IPC_CHANNELS.remoteStatus]: 'none',
  [IPC_CHANNELS.remotePair]: 'required',
  [IPC_CHANNELS.remoteRevoke]: 'required',
  [IPC_CHANNELS.remoteAudit]: 'none',
  [IPC_CHANNELS.remoteDevices]: 'none',
  [IPC_CHANNELS.remoteGrant]: 'required',
  // 'optional', not 'none': over the local API this confirm channel
  // carries { confirm: true } (web-server.ts); a bare internal dispatch
  // with no payload stays valid.
  [IPC_CHANNELS.remoteStart]: 'optional',
  // 'optional', not 'none': over the local API this confirm channel
  // carries { confirm: true } (web-server.ts); a bare internal dispatch
  // with no payload stays valid.
  [IPC_CHANNELS.remotePairingQr]: 'optional',
  [IPC_CHANNELS.remoteStop]: 'none',
  [IPC_CHANNELS.providerList]: 'none',
  [IPC_CHANNELS.providerAdd]: 'required',
  [IPC_CHANNELS.providerRemove]: 'required',
  [IPC_CHANNELS.providerTest]: 'required',
  [IPC_CHANNELS.modelList]: 'optional',
  [IPC_CHANNELS.modelAdd]: 'required',
  [IPC_CHANNELS.modelRemove]: 'required',
  [IPC_CHANNELS.modelDiscover]: 'required',
  [IPC_CHANNELS.modelRateWindows]: 'none',
  [IPC_CHANNELS.credentialStatus]: 'none',
  [IPC_CHANNELS.credentialSet]: 'required',
  [IPC_CHANNELS.credentialClear]: 'required',
  [IPC_CHANNELS.agentBindModel]: 'required',
  [IPC_CHANNELS.agentBindFallback]: 'required',
  [IPC_CHANNELS.agentBindings]: 'none',
  [IPC_CHANNELS.taskList]: 'optional',
  [IPC_CHANNELS.taskCreate]: 'required',
  [IPC_CHANNELS.taskUpdate]: 'required',
  [IPC_CHANNELS.taskRemove]: 'required',
  [IPC_CHANNELS.taskDispatch]: 'required',
  [IPC_CHANNELS.taskRun]: 'required',
  [IPC_CHANNELS.taskComplete]: 'required',
  [IPC_CHANNELS.taskBlock]: 'required',
  [IPC_CHANNELS.taskUnblock]: 'required',
  [IPC_CHANNELS.taskDispatches]: 'required',
  [IPC_CHANNELS.triggerList]: 'optional',
  [IPC_CHANNELS.triggerCreate]: 'required',
  [IPC_CHANNELS.triggerUpdate]: 'required',
  [IPC_CHANNELS.triggerRemove]: 'required',
  [IPC_CHANNELS.triggerRun]: 'required',
  [IPC_CHANNELS.modelPresets]: 'none',
  [IPC_CHANNELS.worktreeList]: 'optional',
  [IPC_CHANNELS.worktreeCreate]: 'required',
  [IPC_CHANNELS.worktreeRemove]: 'required',
  [IPC_CHANNELS.worktreeStatus]: 'required',
  [IPC_CHANNELS.worktreeDiff]: 'required',
  [IPC_CHANNELS.pluginList]: 'none',
  [IPC_CHANNELS.pluginInstall]: 'required',
  [IPC_CHANNELS.pluginEnable]: 'required',
  [IPC_CHANNELS.pluginSetSandbox]: 'required',
  [IPC_CHANNELS.pluginRemove]: 'required',
  [IPC_CHANNELS.pluginBind]: 'required',
  [IPC_CHANNELS.mcpList]: 'none',
  [IPC_CHANNELS.mcpAudit]: 'none',
  [IPC_CHANNELS.mcpApprovals]: 'none',
  [IPC_CHANNELS.mcpApprovalDecide]: 'required',
  [IPC_CHANNELS.mcpInstall]: 'required',
  [IPC_CHANNELS.mcpEnable]: 'required',
  [IPC_CHANNELS.mcpSetSandbox]: 'required',
  [IPC_CHANNELS.mcpRemove]: 'required',
  [IPC_CHANNELS.mcpTools]: 'required',
  [IPC_CHANNELS.mcpCall]: 'required',
  [IPC_CHANNELS.mcpProbe]: 'required',
  [IPC_CHANNELS.agentCatalogList]: 'none',
  [IPC_CHANNELS.agentCatalogInstall]: 'required',
  [IPC_CHANNELS.agentCatalogUpdate]: 'required',
  [IPC_CHANNELS.agentCatalogRemove]: 'required',
  [IPC_CHANNELS.agentCatalogPlan]: 'required',
  [IPC_CHANNELS.agentCatalogPreflight]: 'none',
  [IPC_CHANNELS.runtimeStatus]: 'none',
  [IPC_CHANNELS.runtimeInstall]: 'required',
  [IPC_CHANNELS.runtimeRemove]: 'required',
  [IPC_CHANNELS.toolchainStatus]: 'none',
  [IPC_CHANNELS.toolchainSetDirs]: 'required',
  // 'optional', not 'none': over the local API this confirm channel
  // carries { confirm: true } (web-server.ts); a bare internal dispatch
  // with no payload stays valid.
  [IPC_CHANNELS.backupExport]: 'optional',
  [IPC_CHANNELS.updateStatus]: 'none',
  [IPC_CHANNELS.updateCheck]: 'optional',
  [IPC_CHANNELS.updateDownload]: 'required',
  [IPC_CHANNELS.updateInstall]: 'required',
  [IPC_CHANNELS.updateSetAutoCheck]: 'required',
  [IPC_CHANNELS.desktopWindow]: 'required',
};

/**
 * A malformed request envelope. It opts in to display because the message names
 * only the channel and the expected shape, never internal state.
 */
export class ChannelPayloadError extends Error {
  readonly safeToDisplay = true;
  constructor(message: string) {
    super(message);
    this.name = 'ChannelPayloadError';
  }
}

/**
 * Validates the payload envelope for one channel before a handler can touch it.
 *
 * Handlers narrow their payload with casts; without this guard a null or primitive
 * payload turned into a TypeError deep inside a handler and surfaced as a 500
 * internal error, hiding a plain client mistake. Field-level validation still
 * belongs to each handler; this only enforces the envelope every channel shares.
 */
export function validateChannelPayload(channel: IpcChannel, payload: unknown): void {
  const kind = CHANNEL_PAYLOAD_KIND[channel];
  if (kind === 'none') {
    if (payload !== undefined && payload !== null) {
      throw new ChannelPayloadError(`channel ${channel} takes no payload`);
    }
    return;
  }
  if (payload === undefined || payload === null) {
    if (kind === 'optional') return;
    throw new ChannelPayloadError(`channel ${channel} requires a JSON object payload`);
  }
  if (typeof payload !== 'object' || Array.isArray(payload)) {
    throw new ChannelPayloadError(`channel ${channel} payload must be a JSON object`);
  }
}
