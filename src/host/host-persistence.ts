// Persistence coordinator split out of the AppHost composition root.
//
// AppHost owns services and dispatch; this class owns the two operations that touch
// all of them together: incremental save (writeAll) and restore. Keeping the table
// mapping here means adding a persisted service changes one file instead of growing
// the god class further, and allows tests to exercise save/restore without dispatch.
import type {
  Agent,
  AgentModelBinding,
  AgentSessionRef,
  AgentStatusLine,
  AuditRecord,
  Group,
  McpServerRecord,
  ToolCallAuditRecord,
  MemoryRecord,
  Message,
  PluginBinding,
  PluginRecord,
  RateWindow,
  Skill,
  SkillBinding,
  TaskDispatch,
  Trigger,
  UsageEntry,
  WorkTask,
} from '../contracts/domain.ts';
import type { AppHost } from './app-host.ts';
import type { IncrementalWriter } from './persistence.ts';
import { MAX_SEEN_EVENT_IDS_PER_GROUP } from '../core/conversation/group-engine.ts';
import type { MemoryService } from '../core/recall/memory-service.ts';
import type { WorktreeManager } from '../core/agents/worktree-manager.ts';
import type { ModelRegistry } from '../core/models/registry.ts';
import type { ProviderConfig } from '../core/models/types.ts';
import { MAX_AUDIT_RECORDS } from '../core/remote/audit-log.ts';
import { MAX_TOOL_AUDIT_RECORDS } from '../core/mcp/tool-audit.ts';
import { sealMcpEnv, unsealMcpEnv, type StoredMcpServerRecord } from './mcp-env-secrets.ts';
import { rateWindowKey } from '../core/models/rate-windows.ts';

export class HostPersistence {
  private readonly host: AppHost;

  constructor(host: AppHost) {
    this.host = host;
  }

  /**
   * Persists the current state incrementally: only rows whose content changed are
   * written, and rows that disappeared are removed. Cheap enough to run after every
   * mutation, which is what makes a force-kill lose nothing.
   */
  save(): number {
    const h = this.host;
    // Expired records are already hidden from recall; sweeping them here means any
    // save also removes them from memory and from SQLite, so they cannot pile up.
    // This runs before the writer computes its diff, so the deletion is persisted in
    // the same cycle as whatever mutation triggered this save.
    h.memory.pruneExpired();
    // IncrementalWriter owns the transaction and swaps in the new snapshot only after
    // COMMIT. A rolled-back put/delete therefore remains pending for the next attempt
    // instead of being marked as already durable.
    return h.writer.save(() => this.writeAll(h.writer)).written;
  }

  private writeAll(w: IncrementalWriter): void {
    const h = this.host;
    w.write('agents', h.roster.export().map((a) => ({ id: a.id, data: a })), () => ({ kind: 'agent' }));

    w.write(
      'groups',
      [...h.engine.groups.values()].map((g) => ({ id: g.id, data: g })),
      () => ({ kind: 'group' }),
    );

    // Messages are the only large table; unchanged rows are skipped by the writer.
    const messages: { id: string; data: unknown }[] = [];
    for (const [groupId, list] of h.engine.timelines) {
      for (const m of list) {
        messages.push({ id: m.id, data: m });
        void groupId;
      }
    }
    w.write('messages', messages, (data) => ({ kind: (data as { groupId: string }).groupId }));

    w.write('skills', h.skills.list().map((s) => ({ id: s.id, data: s })), () => ({ kind: 'skill' }));
    w.write(
      'skill_bindings',
      h.skills.bindingList().map((binding) => ({
        id: `${binding.scope}::${binding.ownerId}`,
        data: binding,
      })),
      () => ({ kind: 'skill-binding' }),
    );
    w.write(
      'memory_records',
      h.memory.list().map((r) => ({ id: r.id, data: r })),
      (data) => ({ kind: (data as { scope: string }).scope }),
    );
    w.write(
      'injection_logs',
      h.memory.injections.map((i) => ({ id: i.id, data: i })),
      () => ({ kind: 'injection' }),
    );
    w.write(
      'audit_records',
      h.remote.auditRecords().map((r) => ({ id: r.id, data: r })),
      () => ({ kind: 'audit' }),
    );
    w.write(
      'paired_devices',
      h.remote.trustedDevices().map((d) => ({ id: d.id, data: d })),
      () => ({ kind: 'device' }),
    );
    w.write(
      'usage_entries',
      [...h.ledger.usage].map(([key, usage]) => ({ id: key, data: { key, usage } })),
      () => ({ kind: 'usage' }),
    );
    w.write(
      'ledger_hard_stops',
      [...h.ledger.hardStopped].map((key) => ({ id: key, data: { key } })),
      () => ({ kind: 'budget-hard-stop' }),
    );
    w.write(
      'providers',
      h.registry.listProviders().map((p) => ({ id: p.id, data: p })),
      () => ({ kind: 'provider' }),
    );
    w.write(
      'models',
      h.registry.listModels().map((m) => ({ id: `${m.providerId}::${m.model}`, data: m })),
      () => ({ kind: 'model' }),
    );
    w.write(
      'model_bindings',
      [...h.bindings].map(([agentId, b]) => ({ id: agentId, data: b })),
      () => ({ kind: 'binding' }),
    );
    w.write(
      'worktrees',
      h.worktrees.export().map((record) => ({ id: record.id, data: record })),
      () => ({ kind: 'worktree' }),
    );
    // The row id is the (group, agent) pair, so one agent can resume a different
    // session in each conversation it takes part in.
    w.write(
      'agent_sessions',
      h.sessionRefs.export().map((record) => ({ id: `${record.groupId}::${record.agentId}`, data: record })),
      () => ({ kind: 'agent-session' }),
    );
    w.write(
      'agent_status',
      [...h.statusLines.values()].map((line) => ({ id: line.agentId, data: line })),
      () => ({ kind: 'agent-status' }),
    );
    w.write(
      'tasks',
      h.tasks.list().map((task) => ({ id: task.id, data: task })),
      (data) => ({ kind: (data as WorkTask).groupId }),
    );
    w.write(
      'task_dispatches',
      [...h.tasks.dispatches.values()].map((dispatch) => ({ id: dispatch.id, data: dispatch })),
      (data) => ({ kind: (data as TaskDispatch).taskId }),
    );
    // The row holds a digest, never the webhook secret: an export or a backup of this
    // table cannot be replayed against the endpoint.
    w.write(
      'triggers',
      h.triggers.list().map((trigger) => ({ id: trigger.id, data: trigger })),
      (data) => ({ kind: (data as Trigger).groupId }),
    );
    w.write(
      'plugins',
      h.plugins.exportRecords().map((record) => ({ id: record.pluginId, data: record })),
      () => ({ kind: 'plugin' }),
    );
    // The row id is the agent id: one agent is answered by at most one plugin.
    w.write(
      'plugin_bindings',
      h.plugins.exportBindings().map((binding) => ({ id: binding.agentId, data: binding })),
      () => ({ kind: 'plugin-binding' }),
    );
    w.write(
      'tool_call_audit',
      h.toolAudit.export().map((record) => ({ id: record.id, data: record })),
      () => ({ kind: 'tool-call-audit' }),
    );
    w.write(
      'mcp_servers',
      sealMcpEnv(h.mcp.exportRecords(), h.credentials).map((record) => ({ id: record.serverId, data: record })),
      () => ({ kind: 'mcp-server' }),
    );
    // Pruned in the save cycle rather than on read: the deletion has to be committed too,
    // or the table grows with windows about the past that nothing will ever consult.
    h.rateWindows.prune(h.clock());
    w.write(
      'provider_rate_limits',
      h.rateWindows.export().map((window) => ({
        id: rateWindowKey(window.providerId, window.model),
        data: window,
      })),
      (data) => ({ kind: (data as RateWindow).providerId }),
    );
  }

  restore(): number {
    const h = this.host;
    let n = 0;
    // The in-memory snapshot no longer matches the file; force a full rewrite.
    h.writer.reset();
    // Make restore a replacement, not an append. The old code pushed timeline rows
    // into whatever maps were already there, so a second restore duplicated every
    // message and inflated later prompts/cost. Every restored domain starts empty.
    h.engine.groups.clear();
    h.engine.timelines.clear();
    h.engine.seenEventIds.clear();
    h.skills.skills.clear();
    h.skills.bindings.clear();
    h.ledger.usage.clear();
    h.ledger.hardStopped.clear();
    h.ledger.limits.clear();
    h.statusLines.clear();
    const agents = h.db.list<Agent>('agents');
    h.roster.import(agents, true); n += agents.length;
    // Adopt the on-disk ids like the trimmed tables below: without this, an
    // agent deleted as the first action after launch was never removed from
    // disk (the writer only deletes rows it has seen) and came back on the
    // next start — which would also resurrect the seeded default agent.
    h.writer.adopt('agents', agents.map((a) => a.id));
    for (const g of h.db.list<Group>('groups')) {
      h.engine.groups.set(g.id, g);
      h.engine.ledger.setLimit(g.id, {
        maxTokens: g.budget.maxTokens, maxCost: g.budget.maxCost, maxTurns: g.budget.maxTurns,
      });
      n += 1;
    }
    const msgs = h.db.list<Message>('messages');
    for (const m of msgs) {
      const list = h.engine.timelines.get(m.groupId) ?? [];
      list.push(m);
      h.engine.timelines.set(m.groupId, list);
      n += 1;
    }
    for (const [groupId, list] of h.engine.timelines) {
      list.sort((a, b) => a.createdAt - b.createdAt);
      // Mirror the live engine's bounded replay memory: only the most recent events
      // per group stay in seenEventIds, so a long transcript cannot make startup
      // allocate an ever-growing map. The timeline itself is untouched.
      for (const m of list.slice(-MAX_SEEN_EVENT_IDS_PER_GROUP)) {
        h.engine.seenEventIds.set(`${groupId}::${m.eventId}`, m);
      }
    }
    for (const s of h.db.list<Skill>('skills')) { h.skills.skills.set(s.id, s); n += 1; }
    const skillBindingRows = h.db.entries<SkillBinding>('skill_bindings');
    const validSkillBindings = skillBindingRows.map((row) => row.data).filter((binding) =>
      binding
      && (binding.scope === 'global'
        || (binding.scope === 'agent' && h.roster.get(binding.ownerId) !== undefined)
        || (binding.scope === 'group' && h.engine.groups.has(binding.ownerId))));
    h.skills.restoreBindings(validSkillBindings);
    h.writer.adopt('skill_bindings', skillBindingRows.map((row) => row.id));
    // Upgrade skills written before bindings were persisted: a global-scope skill
    // was advertised as active but had no binding row. Activate it once on load.
    for (const skill of h.skills.list(true)) {
      if (skill.frontmatter.scope !== 'global') continue;
      if (h.skills.bindingList().some((binding) => binding.skillIds.includes(skill.id))) continue;
      h.skills.bind('global', '*', skill.id);
    }
    const memoryRows = h.db.entries<MemoryRecord>('memory_records');
    const injectionRows = h.db.entries<ReturnType<MemoryService['export']>['injections'][number]>('injection_logs');
    const dropped = h.memory.restore({
      records: memoryRows.map((row) => row.data),
      injections: injectionRows.map((row) => row.data),
    });
    // Everything on disk is adopted as "live", so the first save deletes exactly the
    // rows retention and expiry dropped. Without this the trimmed entries stayed on
    // disk forever: the writer only removes ids it saw itself write, which never
    // includes rows from a previous process. Kept after restore rather than in
    // memory.restore(), because only the host knows what the store currently holds.
    h.writer.adopt('injection_logs', injectionRows.map((row) => row.id));
    h.writer.adopt('memory_records', memoryRows.map((row) => row.id));
    if (dropped > 0) h.log('injection log pruned', `${dropped} entries past retention`);
    const expired = h.memory.pruneExpired();
    if (expired > 0) h.log('expired memories pruned', `${expired} records past expiry`);
    n += h.memory.list().length;
    // Only the newest records survive AuditLog.restore(), so decode just that tail
    // instead of parsing an oversized legacy table in full. Every on-disk id is still
    // adopted (ids-only query) so the next save deletes exactly what was trimmed.
    const toolAuditRows = h.db.tailEntries<ToolCallAuditRecord>('tool_call_audit', MAX_TOOL_AUDIT_RECORDS);
    h.toolAudit.restore(toolAuditRows.map((row) => row.data));
    h.writer.adopt('tool_call_audit', h.db.ids('tool_call_audit'));
    const auditRows = h.db.tailEntries<AuditRecord>('audit_records', MAX_AUDIT_RECORDS);
    h.remote.audit.restore(auditRows.map((row) => row.data));
    h.writer.adopt('audit_records', h.db.ids('audit_records'));
    const deviceRows = h.db.entries<ReturnType<typeof h.remote.trustedDevices>[number]>('paired_devices');
    const discardedDevices = h.remote.devices.restore(deviceRows.map((row) => row.data));
    // Keep the on-disk ids, including invalid, duplicate and legacy revoked rows. The
    // first save will delete exactly those the validated registry no longer exposes.
    h.writer.adopt('paired_devices', deviceRows.map((row) => row.id));
    if (discardedDevices > 0) h.log('paired devices pruned', `${discardedDevices} invalid or duplicate rows`);
    for (const entry of h.db.list<{ key: string; usage: UsageEntry }>('usage_entries')) {
      h.ledger.usage.set(entry.key, entry.usage); n += 1;
    }
    const hardStops = h.db.list<{ key: string }>('ledger_hard_stops');
    for (const entry of hardStops) h.ledger.hardStopped.add(entry.key);
    h.writer.adopt('ledger_hard_stops', hardStops.map((entry) => entry.key));
    n += hardStops.length;
    h.registry.restore({
      providers: h.db.list<ProviderConfig>('providers'),
      models: h.db.list<ReturnType<ModelRegistry['listModels']>[number]>('models'),
    });
    // Legacy versions wrote every provider's key under the same `default` ref.
    // There is no safe way to decide which provider the surviving secret belonged
    // to, so detach every provider to its own ref and drop the ambiguous secret.
    // Those providers report a missing credential and the person re-enters it once.
    const providersByRef = new Map<string, ProviderConfig[]>();
    for (const provider of h.registry.listProviders()) {
      if (!provider.credentialRef) continue;
      const list = providersByRef.get(provider.credentialRef) ?? [];
      list.push(provider);
      providersByRef.set(provider.credentialRef, list);
    }
    for (const [ref, providers] of providersByRef) {
      if (providers.length < 2) continue;
      for (const provider of providers) {
        h.registry.setCredentialRef(provider.id, `provider:${provider.id}`);
      }
      if (h.credentials.get(ref) !== null) h.credentials.remove(ref);
      h.log('credentials', `detached ambiguous shared ref from ${providers.length} providers`);
    }
    h.bindings.clear();
    for (const entry of h.db.entries<AgentModelBinding>('model_bindings')) {
      // The row id is the agent id; the binding itself holds the model target.
      if (!h.registry.findModel(entry.data.providerId, entry.data.model)) continue;
      const fallback = entry.data.fallback;
      const usable = fallback
        && h.registry.findModel(fallback.providerId, fallback.model) !== null
        && !(fallback.providerId === entry.data.providerId && fallback.model === entry.data.model)
        ? fallback
        : null;
      // A fallback whose model was removed while this file was closed is dropped
      // rather than kept as a promise that every turn would fail to keep.
      h.bindings.set(entry.id, {
        providerId: entry.data.providerId,
        model: entry.data.model,
        ...(usable ? { fallback: usable } : {}),
      });
    }
    // Plugins are revalidated on the way in: a stored manifest that today's rules would
    // refuse must not start a process just because an older build wrote the row.
    // Bindings to a dropped plugin, or to an agent that no longer exists, go with it.
    const pluginRows = h.db.entries<PluginRecord>('plugins');
    const pluginBindingRows = h.db.entries<PluginBinding>('plugin_bindings');
    const restoredPlugins = h.plugins.restore(
      pluginRows.map((row) => row.data),
      pluginBindingRows.map((row) => row.data),
      { agentExists: (agentId) => h.roster.get(agentId) !== undefined },
    );
    // Adopt every on-disk id, including the rows validation dropped, so the next save
    // deletes exactly what is no longer live instead of resurrecting it.
    h.writer.adopt('plugins', pluginRows.map((row) => row.id));
    h.writer.adopt('plugin_bindings', pluginBindingRows.map((row) => row.id));
    if (restoredPlugins.records < pluginRows.length || restoredPlugins.bindings < pluginBindingRows.length) {
      h.log(
        'plugins pruned',
        `${pluginRows.length - restoredPlugins.records} invalid plugins, ${pluginBindingRows.length - restoredPlugins.bindings} orphan bindings`,
      );
    }
    n += restoredPlugins.records;
    // A configured model with an unbound agent used to mean silent offline-mock
    // replies. Bind unbound agents to the first configured model on load.
    const firstModel = h.registry.listModels()[0];
    if (firstModel) {
      for (const agent of h.roster.list()) {
        if (!h.bindings.has(agent.id) && !h.plugins.adapterFor(agent.id)) {
          h.bindings.set(agent.id, { providerId: firstModel.providerId, model: firstModel.model });
        }
      }
    }
    // MCP servers are revalidated on the way in for the same reason plugins are: a
    // stored row must not be able to launch a command that an install would refuse.
    const mcpRows = h.db.entries<StoredMcpServerRecord>('mcp_servers');
    const restoredMcp = h.mcp.restore(unsealMcpEnv(mcpRows.map((row) => row.data), h.credentials, h.log));
    h.writer.adopt('mcp_servers', mcpRows.map((row) => row.id));
    if (restoredMcp < mcpRows.length) {
      h.log('mcp servers pruned', `${mcpRows.length - restoredMcp} invalid rows`);
    }
    n += restoredMcp;
    // Worktree rows are adopted even when stale on disk: the record is still the
    // only way the person can see and remove it from the interface.
    const worktreeRows = h.db.entries<ReturnType<WorktreeManager['export']>[number]>('worktrees');
    const restoredWorktrees = h.worktrees.restore(worktreeRows.map((row) => row.data));
    h.writer.adopt('worktrees', worktreeRows.map((row) => row.id));
    if (restoredWorktrees < worktreeRows.length) {
      h.log('worktrees pruned', `${worktreeRows.length - restoredWorktrees} invalid rows`);
    }
    n += restoredWorktrees;
    const sessionRows = h.db.entries<AgentSessionRef>('agent_sessions');
    h.sessionRefs.restore(sessionRows.map((row) => row.data));
    // Adopt the on-disk ids so a handle dropped by validation is deleted on the next
    // save instead of surviving as a promise the next turn would try to resume.
    h.writer.adopt('agent_sessions', sessionRows.map((row) => row.id));
    n += h.sessionRefs.list().length;
    const statusRows = h.db.entries<AgentStatusLine>('agent_status');
    h.statusLines.clear();
    for (const row of statusRows) h.statusLines.set(row.id, row.data);
    h.writer.adopt('agent_status', statusRows.map((row) => row.id));
    n += statusRows.length;
    const taskRows = h.db.entries<WorkTask>('tasks');
    const dispatchRows = h.db.entries<TaskDispatch>('task_dispatches');
    const restoredTasks = h.tasks.restore({
      tasks: taskRows.map((row) => row.data),
      dispatches: dispatchRows.map((row) => row.data),
    });
    // Adopt every on-disk id, including rows validation dropped, so the next save
    // removes exactly what is no longer live.
    h.writer.adopt('tasks', taskRows.map((row) => row.id));
    h.writer.adopt('task_dispatches', dispatchRows.map((row) => row.id));
    n += restoredTasks;
    // Triggers are revalidated under today's rules, and a schedule whose slot passed
    // while the app was closed moves to its next future window instead of firing for
    // a window nobody waited for.
    const triggerRows = h.db.entries<Trigger>('triggers');
    const restoredTriggers = h.triggers.restore(triggerRows.map((row) => row.data));
    h.writer.adopt('triggers', triggerRows.map((row) => row.id));
    if (restoredTriggers < triggerRows.length) {
      h.log('triggers pruned', `${triggerRows.length - restoredTriggers} invalid rows`);
    }
    n += restoredTriggers;
    // Rate windows are revalidated under today's rules: an unreadable end, an unknown
    // source, or one that has already passed is dropped rather than trusted. A window
    // years in the future would otherwise disable a target that works.
    const rateWindowRows = h.db.entries<RateWindow>('provider_rate_limits');
    const restoredWindows = h.rateWindows.restore(rateWindowRows.map((row) => row.data));
    h.writer.adopt('provider_rate_limits', rateWindowRows.map((row) => row.id));
    if (restoredWindows < rateWindowRows.length) {
      h.log('rate windows pruned', `${rateWindowRows.length - restoredWindows} expired or invalid rows`);
    }
    n += restoredWindows;
    return n;
  }
}
