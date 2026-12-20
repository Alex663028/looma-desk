import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSkillDocument, SkillDocumentError } from '../src/core/capabilities/skill-parser.ts';
import { SkillRegistry, SkillRegistryError } from '../src/core/capabilities/skill-registry.ts';

const VALID = `---
name: meeting-notes
description: Turns a raw transcript into structured notes
version: 1.2.0
triggers: [transcript, meeting]
inputs: [text, attendees]
scope: agent
license: MIT
---
# Instructions
Read the transcript and produce a summary, decisions and action items.`;

test('F3: parses a valid skill document', () => {
  const p = parseSkillDocument(VALID);
  assert.equal(p.frontmatter.name, 'meeting-notes');
  assert.equal(p.frontmatter.version, '1.2.0');
  assert.deepEqual(p.frontmatter.triggers, ['transcript', 'meeting']);
  assert.equal(p.frontmatter.scope, 'agent');
  assert.ok(p.body.startsWith('# Instructions'));
  assert.equal(p.contentHash.length, 64);
  assert.match(p.contentHash, /^[0-9a-f]{64}$/);
});

test('F3: rejects malformed documents with a named reason', () => {
  assert.throws(() => parseSkillDocument('no frontmatter'), (e: unknown) => {
    assert.ok(e instanceof SkillDocumentError);
    assert.match(e.reason, /frontmatter delimiter/i);
    return true;
  });
  assert.throws(() => parseSkillDocument('---\nname: x\n---\nbody'), (e: unknown) => {
    assert.ok(e instanceof SkillDocumentError);
    assert.match(e.reason, /required field/i);
    return true;
  });
  assert.throws(() => parseSkillDocument('---\nname: x\ndescription: y\nversion: nope\nscope: everywhere\n---\nbody'), (e: unknown) => {
    assert.ok(e instanceof SkillDocumentError);
    return true;
  });
});

test('F3: commas in a description stay text and the closing delimiter must be its own line', () => {
  const withCommas = VALID.replace(
    'description: Turns a raw transcript into structured notes',
    'description: Turns transcripts into notes, decisions, and action items',
  );
  const parsed = parseSkillDocument(withCommas);
  assert.equal(parsed.frontmatter.description, 'Turns transcripts into notes, decisions, and action items');

  const fakeClose = '---\nname: x\ndescription: d\nversion: 1.0.0\n---not-a-delimiter\nbody';
  assert.throws(() => parseSkillDocument(fakeClose), (e: unknown) => e instanceof SkillDocumentError);
});

test('F3: install / enable / version history / provenance', () => {
  const r = new SkillRegistry();
  const s = r.install(VALID, 'local://skills/meeting-notes');
  assert.equal(s.enabled, true);
  assert.equal(s.versions.length, 1);
  assert.equal(s.source, 'local://skills/meeting-notes');

  const updated = r.install(VALID.replace('version: 1.2.0', 'version: 1.3.0'), 'local://skills/meeting-notes');
  assert.equal(updated.id, s.id, 're-install keeps the same skill identity');
  assert.equal(r.versions(s.id).length, 2, 'a changed hash adds a version');
  assert.equal(r.versions(s.id)[1]?.version, '1.3.0');

  r.setEnabled(s.id, false);
  assert.equal(r.list(true).length, 0);
});

test('F3: bindings resolve global + agent + group, enabled only', () => {
  const r = new SkillRegistry();
  const s = r.install(VALID, 'local://x');
  r.bind('agent', 'a1', s.id);
  assert.equal(r.forAgent('a1').length, 1);
  assert.equal(r.forAgent('a2').length, 0);
  r.bind('global', '*', s.id);
  assert.equal(r.forAgent('a2').length, 1);
  r.bind('group', 'g1', s.id);
  assert.equal(r.forAgent('a3', 'g1').length, 1);
  assert.throws(() => r.bind('agent', 'a1', 'does-not-exist'), SkillRegistryError);
});

test('F3: a skill is data, not compiled code', () => {
  const p = parseSkillDocument(VALID);
  assert.equal(typeof p.body, 'string');
  assert.ok(!p.body.includes('import '));
});
