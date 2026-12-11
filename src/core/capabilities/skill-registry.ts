import type { Identifier, Skill, SkillFrontmatter } from '../../contracts/domain.ts';
import type { EventSink } from '../../contracts/events.ts';
import { parseSkillDocument } from './skill-parser.ts';
import { CollectingEventSink } from '../events.ts';
import { newId, now } from '../util.ts';

export class SkillRegistryError extends Error {}

export type BindingScope = 'global' | 'agent' | 'group';

export class SkillRegistry {
  skills = new Map<Identifier, Skill>();
  bindings = new Map<string, Identifier[]>();
  sink: EventSink;

  constructor(sink: EventSink = new CollectingEventSink()) {
    this.sink = sink;
  }

  private bindingKey(scope: BindingScope, ownerId: Identifier): string {
    return `${scope}::${ownerId}`;
  }

  install(document: string, source: string): Skill {
    const parsed = parseSkillDocument(document);
    const ts = now();
    const existing = [...this.skills.values()].find(
      (s) => s.frontmatter.name.toLowerCase() === parsed.frontmatter.name.toLowerCase(),
    );

    if (existing) {
      const prior = existing.versions[existing.versions.length - 1];
      if (prior && prior.contentHash !== parsed.contentHash) {
        existing.versions.push({
          version: parsed.frontmatter.version,
          contentHash: parsed.contentHash,
          installedAt: ts,
        });
      }
      const updated: Skill = {
        ...existing,
        frontmatter: parsed.frontmatter,
        body: parsed.body,
        source,
      };
      this.skills.set(existing.id, updated);
      return updated;
    }

    const skill: Skill = {
      id: newId('skill'),
      frontmatter: parsed.frontmatter,
      body: parsed.body,
      source,
      enabled: true,
      installedAt: ts,
      versions: [{ version: parsed.frontmatter.version, contentHash: parsed.contentHash, installedAt: ts }],
    };
    this.skills.set(skill.id, skill);
    this.sink.emit({ type: 'skill.installed', at: ts, skillId: skill.id });
    return skill;
  }

  get(id: Identifier): Skill | undefined {
    return this.skills.get(id);
  }

  list(enabledOnly = false): Skill[] {
    return [...this.skills.values()].filter((s) => !enabledOnly || s.enabled);
  }

  setEnabled(id: Identifier, enabled: boolean): Skill {
    const skill = this.skills.get(id);
    if (!skill) throw new SkillRegistryError(`Unknown skill: ${id}`);
    const next = { ...skill, enabled };
    this.skills.set(id, next);
    return next;
  }

  uninstall(id: Identifier): boolean {
    const removed = this.skills.delete(id);
    for (const [key, ids] of this.bindings) {
      this.bindings.set(key, ids.filter((x) => x !== id));
    }
    return removed;
  }

  bind(scope: BindingScope, ownerId: Identifier, skillId: Identifier): void {
    if (!this.skills.has(skillId)) throw new SkillRegistryError(`Unknown skill: ${skillId}`);
    const key = this.bindingKey(scope, ownerId);
    const ids = this.bindings.get(key) ?? [];
    if (!ids.includes(skillId)) this.bindings.set(key, [...ids, skillId]);
  }

  unbind(scope: BindingScope, ownerId: Identifier, skillId: Identifier): void {
    const key = this.bindingKey(scope, ownerId);
    this.bindings.set(key, (this.bindings.get(key) ?? []).filter((x) => x !== skillId));
  }

  // Effective skills for an agent: global + agent-specific + group-specific, enabled only.
  forAgent(agentId: Identifier, groupId: Identifier | null = null): Skill[] {
    const ids = new Set<Identifier>();
    for (const id of this.bindings.get(this.bindingKey('global', '*')) ?? []) ids.add(id);
    for (const id of this.bindings.get(this.bindingKey('agent', agentId)) ?? []) ids.add(id);
    if (groupId) for (const id of this.bindings.get(this.bindingKey('group', groupId)) ?? []) ids.add(id);
    return [...ids].map((id) => this.skills.get(id)).filter((s): s is Skill => !!s && s.enabled);
  }

  versions(id: Identifier): Skill['versions'] {
    const s = this.skills.get(id);
    if (!s) throw new SkillRegistryError(`Unknown skill: ${id}`);
    return [...s.versions];
  }

  frontmatters(): SkillFrontmatter[] {
    return this.list().map((s) => s.frontmatter);
  }
}
