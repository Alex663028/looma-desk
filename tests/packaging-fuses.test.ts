import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { childEnvironment, isLaunchHijackingName } from '../src/core/child-env.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('packaged exe ignores ELECTRON_RUN_AS_NODE (double-click must open a window)', () => {
  const yml = readFileSync(join(root, 'electron-builder.yml'), 'utf8');
  assert.match(yml, /^electronFuses:$/m);
  assert.match(yml, /^\s+runAsNode: false$/m);
  assert.match(yml, /^\s+enableNodeOptionsEnvironmentVariable: false$/m);
  assert.match(yml, /^\s+enableNodeCliInspectArguments: false$/m);
});

test('children never inherit ELECTRON_RUN_AS_NODE, even explicitly', () => {
  const env = childEnvironment(
    { ELECTRON_RUN_AS_NODE: '1', PATH: '/usr/bin' },
    { ELECTRON_RUN_AS_NODE: '1' },
  );
  assert.equal(env['ELECTRON_RUN_AS_NODE'], undefined);
  assert.equal(isLaunchHijackingName('electron_run_as_node'), true);
});
