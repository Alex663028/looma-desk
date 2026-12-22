// Revoke means the whole tree: a helper spawned by a plugin or MCP server must
// not outlive the stop that was meant to end it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { killProcessTree, processGroupSpawnOptions } from '../src/core/process-tree.ts';
import { EventEmitter } from 'node:events';

test('process tree: killing the child also kills its grandchild', { skip: process.platform === 'win32' }, async () => {
  // The child spawns a grandchild that would sleep for a minute, prints its
  // pid, and sleeps itself.
  const script = `
    const { spawn } = require('node:child_process');
    const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    console.log(grandchild.pid);
    setTimeout(() => {}, 60000);
  `;
  const child = spawn(process.execPath, ['-e', script], {
    ...processGroupSpawnOptions(),
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const grandchildPid = await new Promise<number>((resolve, reject) => {
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      const pid = Number.parseInt(buffer.trim(), 10);
      if (Number.isFinite(pid)) resolve(pid);
    });
    child.on('error', reject);
  });
  assert.ok(grandchildPid > 0);
  // Alive before the kill.
  process.kill(grandchildPid, 0);

  killProcessTree(child);
  await new Promise((resolve) => child.on('exit', resolve));

  // The grandchild may take a moment to be reaped; poll briefly.
  const deadline = Date.now() + 5_000;
  let alive = true;
  while (Date.now() < deadline) {
    try {
      process.kill(grandchildPid, 0);
    } catch {
      alive = false;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(alive, false, 'the grandchild must not outlive the tree kill');
});

test('process tree: a failing taskkill on Windows falls back to the direct kill', () => {
  let directKills = 0;
  const child = { pid: 4242, kill: () => { directKills += 1; return true; } };
  const failingSpawn = (() => {
    const proc = new EventEmitter() as InstanceType<typeof EventEmitter> & { unref: () => void };
    proc.unref = () => {};
    queueMicrotask(() => proc.emit('error', new Error('taskkill missing')));
    return proc;
  }) as never;
  killProcessTree(child, 'win32', failingSpawn);
  return new Promise<void>((resolve) => {
    setTimeout(() => {
      assert.equal(directKills, 1, 'the direct child is killed when taskkill cannot start');
      resolve();
    }, 20);
  });
});
