// Binary pins: the executable approved at install is the one that runs, or the
// spawn is refused. Covers the pin itself plus both registries' gates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pinCommand, storedCommandPin, verifyCommandPin } from '../src/core/command-pin.ts';
import { McpRegistry } from '../src/core/mcp/registry.ts';
import { PluginRegistry } from '../src/core/plugins/plugin-registry.ts';

function tempFile(content: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'looma-pin-'));
  const path = join(dir, 'tool.bin');
  writeFileSync(path, content);
  return { dir, path };
}

test('pin: unchanged and touched-but-identical files pass, changed bytes refuse', () => {
  const { dir, path } = tempFile('approved-bytes');
  try {
    const pin = pinCommand(path);
    assert.ok(pin);
    assert.match(pin.sha256, /^[0-9a-f]{64}$/);
    assert.equal(verifyCommandPin(path, pin), 'ok');
    // Same bytes rewritten (a reinstall of the same build): mtime moves, hash does not.
    writeFileSync(path, 'approved-bytes');
    assert.equal(verifyCommandPin(path, pin), 'ok');
    writeFileSync(path, 'different-bytes!');
    assert.equal(verifyCommandPin(path, pin), 'changed');
    rmSync(path);
    assert.equal(verifyCommandPin(path, pin), 'missing');
    assert.equal(verifyCommandPin(path, null), 'unpinned');
    assert.equal(pinCommand(path), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pin: a malformed stored pin is treated as no pin', () => {
  assert.equal(storedCommandPin(null), null);
  assert.equal(storedCommandPin({ sha256: 'xyz', size: 1, mtimeMs: 1 }), null);
  assert.equal(storedCommandPin({ sha256: 'a'.repeat(64), size: -1, mtimeMs: 1 }), null);
  assert.deepEqual(
    storedCommandPin({ sha256: 'a'.repeat(64), size: 3, mtimeMs: 4 }),
    { sha256: 'a'.repeat(64), size: 3, mtimeMs: 4 },
  );
});

test('pin: an MCP server whose binary changed is refused before spawn', async () => {
  const { dir, path } = tempFile('approved');
  try {
    const registry = new McpRegistry();
    const record = registry.install({ id: 'pinned', command: path, args: [] });
    assert.ok(record.commandPin, 'install records the pin');
    registry.setEnabled('pinned', true);
    writeFileSync(path, 'replaced!');
    await assert.rejects(registry.tools('pinned'), /changed since it was installed/);
    await assert.rejects(registry.call('pinned', 'echo', {}), /changed since it was installed/);
    // Remove + reinstall is the deliberate re-approval path.
    registry.remove('pinned');
    const reinstalled = registry.install({ id: 'pinned', command: path, args: [] });
    assert.notEqual(reinstalled.commandPin?.sha256, record.commandPin?.sha256);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pin: a plugin whose binary changed is refused before spawn', async () => {
  const { dir, path } = tempFile('approved');
  try {
    const registry = new PluginRegistry();
    const record = registry.install({
      api: 1, id: 'pinned.plugin', name: 'Pinned', version: '1.0.0',
      command: path, args: [], capabilities: ['chat'], timeoutMs: 5_000,
    });
    assert.ok(record.commandPin, 'install records the pin');
    registry.bind('agent-1', 'pinned.plugin');
    writeFileSync(path, 'replaced!');
    const adapter = registry.adapterFor('agent-1');
    assert.ok(adapter);
    await assert.rejects(
      adapter.invoke({
        agentId: 'agent-1', prompt: 'hi', context: 'hi', skills: [], memories: [],
        remainingTokens: null,
      }),
      /changed since it was installed/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
