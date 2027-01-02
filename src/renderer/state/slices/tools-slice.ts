// Plugin and MCP tool-server actions.
import type { AppStore } from '../app-store.ts';
import type { Identifier, McpCallResult, McpProbeResult, McpToolInfo, ToolApprovalView } from '../../../contracts/domain.ts';
import { IPC_CHANNELS } from '../../../contracts/ipc.ts';
import { t } from '../../view-model/i18n.ts';
import { errorMessage, failureDetail } from '../../view-model/action-feedback.ts';

export interface ToolsActions {
  /**
   * Installs a plugin from the manifest text the person pasted.
   *
   * The document goes over the wire as text rather than as an object: the host parses
   * it, so a missing comma is reported as "not valid JSON" instead of arriving as a
   * shape that fails a type check somewhere further in.
   */
  installPlugin(document: string): Promise<void>;
  setPluginEnabled(pluginId: Identifier, enabled: boolean): Promise<void>;
  setPluginSandbox(pluginId: Identifier, sandboxed: boolean): Promise<void>;
  removePlugin(pluginId: Identifier): Promise<void>;
  /** Points an agent at a plugin, or back at nothing. */
  bindAgentPlugin(agentId: Identifier, pluginId: Identifier | null): Promise<void>;
  /**
   * Installs an MCP server from the manifest text the person pasted.
   *
   * The document goes over the wire as text, so a missing brace is reported as
   * "not valid JSON" by the host rather than as a shape error locally.
   */
  installMcpServer(document: string): Promise<boolean>;
  setMcpEnabled(serverId: Identifier, enabled: boolean): Promise<void>;
  setMcpSandbox(serverId: Identifier, sandboxed: boolean): Promise<void>;
  removeMcpServer(serverId: Identifier): Promise<void>;
  /** Asks a server for its tool list; cached per server until disabled or removed. */
  loadMcpTools(serverId: Identifier): Promise<boolean>;
  /** Tests an endpoint from a manifest document without installing it. */
  probeMcpNode(document: string): Promise<McpProbeResult>;
  /** Calls one tool and keeps the outcome, error text included, for the call card. */
  callMcpTool(serverId: Identifier, tool: string, args?: Record<string, unknown>): Promise<void>;
  /** Polls destructive tool calls waiting for a decision. */
  refreshApprovals(): Promise<void>;
  decideApproval(id: string, decision: 'once' | 'session' | 'deny'): Promise<void>;
}

export const toolsActions = {
  async installPlugin(this: AppStore, document: string): Promise<void> {
    this.set({ pluginBusy: true, pluginError: null });
    try {
      await this.invoke(IPC_CHANNELS.pluginInstall, { document, confirm: true });
      await this.refresh();
      this.set({ notice: t('plugins.installed') });
    } catch (e) {
      this.set({ pluginError: errorMessage(e) });
    } finally {
      this.set({ pluginBusy: false });
    }
  },

  async setPluginEnabled(this: AppStore, pluginId: Identifier, enabled: boolean): Promise<void> {
    this.set({ pluginBusy: true, pluginError: null });
    try {
      await this.invoke(IPC_CHANNELS.pluginEnable, { pluginId, enabled });
      await this.refresh();
    } catch (e) {
      this.set({ pluginError: errorMessage(e) });
    } finally {
      this.set({ pluginBusy: false });
    }
  },

  async setPluginSandbox(this: AppStore, pluginId: Identifier, sandboxed: boolean): Promise<void> {
    this.set({ pluginBusy: true, pluginError: null });
    try {
      await this.invoke(IPC_CHANNELS.pluginSetSandbox, { pluginId, sandboxed });
      await this.refresh();
    } catch (e) {
      this.set({ pluginError: errorMessage(e) });
    } finally {
      this.set({ pluginBusy: false });
    }
  },

  async removePlugin(this: AppStore, pluginId: Identifier): Promise<void> {
    this.set({ pluginBusy: true, pluginError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.pluginRemove, { pluginId }) as { removed: boolean; unbound: number };
      await this.refresh();
      this.set({ notice: t('plugins.removed') });
      // A removal that silently took an agent's route away is the one outcome a person
      // must be told about; the count comes from the host, not from the local list.
      if (result.unbound > 0) this.set({ notice: t('plugins.removedUnbound', { n: result.unbound }) });
    } catch (e) {
      this.set({ pluginError: errorMessage(e) });
    } finally {
      this.set({ pluginBusy: false });
    }
  },

  async bindAgentPlugin(this: AppStore, agentId: Identifier, pluginId: Identifier | null): Promise<void> {
    this.set({ pluginBusy: true, pluginError: null });
    try {
      await this.invoke(IPC_CHANNELS.pluginBind, { agentId, pluginId });
      await this.refresh();
      const plugin = pluginId === null ? null : this.state.plugins.find((p) => p.pluginId === pluginId);
      this.set({
        notice: plugin ? t('plugins.bound', { name: plugin.name }) : t('plugins.unbound'),
      });
    } catch (e) {
      this.set({ pluginError: errorMessage(e) });
    } finally {
      this.set({ pluginBusy: false });
    }
  },

  async installMcpServer(this: AppStore, document: string): Promise<boolean> {
    this.set({ mcpBusy: true, mcpError: null });
    try {
      await this.invoke(IPC_CHANNELS.mcpInstall, { document, confirm: true });
      await this.refresh();
      this.set({ notice: t('mcp.installed') });
      return true;
    } catch (e) {
      this.set({ mcpError: errorMessage(e) });
      return false;
    } finally {
      this.set({ mcpBusy: false });
    }
  },

  async setMcpEnabled(this: AppStore, serverId: Identifier, enabled: boolean): Promise<void> {
    this.set({ mcpBusy: true, mcpError: null });
    try {
      await this.invoke(IPC_CHANNELS.mcpEnable, { serverId, enabled });
      const mcpTools = { ...this.state.mcpTools };
      const mcpCallResult = this.state.mcpCallResult?.serverId === serverId ? null : this.state.mcpCallResult;
      if (!enabled) delete mcpTools[serverId];
      this.set({ mcpTools, mcpCallResult });
      await this.refresh();
    } catch (e) {
      this.set({ mcpError: errorMessage(e) });
    } finally {
      this.set({ mcpBusy: false });
    }
  },

  async setMcpSandbox(this: AppStore, serverId: Identifier, sandboxed: boolean): Promise<void> {
    this.set({ mcpBusy: true, mcpError: null });
    try {
      await this.invoke(IPC_CHANNELS.mcpSetSandbox, { serverId, sandboxed });
      await this.refresh();
    } catch (e) {
      this.set({ mcpError: errorMessage(e) });
    } finally {
      this.set({ mcpBusy: false });
    }
  },

  async removeMcpServer(this: AppStore, serverId: Identifier): Promise<void> {
    this.set({ mcpBusy: true, mcpError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.mcpRemove, { serverId }) as { removed?: boolean };
      const failure = failureDetail(result);
      if (failure) {
        this.set({ mcpError: failure });
        return;
      }
      const mcpTools = { ...this.state.mcpTools };
      delete mcpTools[serverId];
      const mcpCallResult = this.state.mcpCallResult?.serverId === serverId ? null : this.state.mcpCallResult;
      this.set({ mcpTools, mcpCallResult });
      await this.refresh();
      this.set({ notice: t('mcp.removed') });
    } catch (e) {
      this.set({ mcpError: errorMessage(e) });
    } finally {
      this.set({ mcpBusy: false });
    }
  },

  async loadMcpTools(this: AppStore, serverId: Identifier): Promise<boolean> {
    this.set({ mcpBusy: true, mcpError: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.mcpTools, { serverId });
      const list = Array.isArray(result) ? result as McpToolInfo[] : [];
      this.set({ mcpTools: { ...this.state.mcpTools, [serverId]: list } });
      return true;
    } catch (e) {
      this.set({ mcpError: errorMessage(e) });
      return false;
    } finally {
      this.set({ mcpBusy: false });
    }
  },

  async probeMcpNode(this: AppStore, document: string): Promise<McpProbeResult> {
    try {
      const result = await this.invoke(IPC_CHANNELS.mcpProbe, { document }) as McpProbeResult | undefined;
      if (result && typeof result.ok === 'boolean') return result;
      return { ok: false, kind: 'server', detail: 'the host returned no probe result' };
    } catch (e) {
      return { ok: false, kind: 'server', detail: errorMessage(e) };
    }
  },

  async callMcpTool(
    this: AppStore,
    serverId: Identifier,
    tool: string,
    args: Record<string, unknown> = {},
  ): Promise<void> {
    this.set({ mcpBusy: true, mcpError: null, mcpCallResult: null });
    try {
      const result = await this.invoke(IPC_CHANNELS.mcpCall, { serverId, tool, args, confirm: true }) as McpCallResult | undefined;
      this.set({
        mcpCallResult: {
          serverId,
          tool,
          text: typeof result?.text === 'string' ? result.text : '',
          isError: result?.isError === true,
        },
      });
    } catch (e) {
      this.set({ mcpError: errorMessage(e) });
    } finally {
      this.set({ mcpBusy: false });
    }
  },

  async refreshApprovals(this: AppStore): Promise<void> {
    try {
      const rows = await this.invoke(IPC_CHANNELS.mcpApprovals, undefined);
      if (!Array.isArray(rows)) return;
      const next = rows as ToolApprovalView[];
      const prev = this.state.mcpApprovals;
      // Polled every second on every pane: only notify when something changed,
      // or the whole app re-renders once a second for nothing.
      const same = prev.length === next.length
        && prev.every((row, i) => row.id === next[i]?.id && row.expiresAt === next[i]?.expiresAt);
      if (!same) this.set({ mcpApprovals: next });
    } catch {
      // A host without the approval channel simply has nothing pending.
    }
  },

  async decideApproval(this: AppStore, id: string, decision: 'once' | 'session' | 'deny'): Promise<void> {
    this.set({ mcpApprovals: this.state.mcpApprovals.filter((row) => row.id !== id) });
    try {
      await this.invoke(IPC_CHANNELS.mcpApprovalDecide, { id, decision, confirm: true });
    } catch (e) {
      this.set({ mcpError: errorMessage(e) });
    }
    await this.refreshApprovals();
  },
} satisfies ToolsActions;
