// The destructive-call approval queue: explicit allow only, everything else no.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolApprovalQueue, toolNameLooksWrite, toolNeedsApproval } from '../src/core/mcp/tool-approvals.ts';

const request = {
  agentId: 'a1', serverId: 'files', tool: 'delete',
  args: { path: '/tmp/x' }, destructive: true, openWorld: false,
};

test('approvals: allow once, deny, and session memory', async () => {
  const queue = new ToolApprovalQueue({ timeoutMs: 5_000 });
  const first = queue.request(request);
  assert.equal(queue.list().length, 1);
  assert.match(queue.list()[0]?.argsPreview ?? '', /\/tmp\/x/);
  assert.equal(queue.decide(queue.list()[0]!.id, 'once'), true);
  assert.equal(await first, true);
  assert.equal(queue.list().length, 0);

  const second = queue.request(request);
  assert.equal(queue.decide(queue.list()[0]!.id, 'deny'), true);
  assert.equal(await second, false);

  const third = queue.request(request);
  assert.equal(queue.decide(queue.list()[0]!.id, 'session'), true);
  assert.equal(await third, true);
  // Session approval is remembered per agent+server+tool, and only that.
  assert.equal(await queue.request(request), true);
  assert.equal(queue.list().length, 0, 'a session-approved call does not prompt again');
  const other = queue.request({ ...request, tool: 'wipe' });
  assert.equal(queue.list().length, 1, 'a different tool still prompts');
  queue.decide(queue.list()[0]!.id, 'deny');
  assert.equal(await other, false);
  assert.equal(queue.decide('missing', 'once'), false);
});

test('approvals: timeout and turn cancellation both refuse', async () => {
  const queue = new ToolApprovalQueue({ timeoutMs: 20 });
  assert.equal(await queue.request(request), false, 'no answer in time means no');
  assert.equal(queue.list().length, 0);

  const slow = new ToolApprovalQueue({ timeoutMs: 60_000 });
  const controller = new AbortController();
  const pending = slow.request(request, controller.signal);
  controller.abort();
  assert.equal(await pending, false, 'a cancelled turn does not leave a prompt behind');
  assert.equal(slow.list().length, 0);
});

test('approvals: annotation defaults are fail-closed', () => {
  assert.equal(toolNeedsApproval('echo', { readOnly: true }), false);
  assert.equal(toolNeedsApproval('echo', { readOnly: false, destructive: false }), false);
  assert.equal(toolNeedsApproval('echo', { destructive: true }), true);
  assert.equal(toolNeedsApproval('echo', { readOnly: false }), true);
  assert.equal(toolNeedsApproval('echo', null), true);
  assert.equal(toolNeedsApproval('echo', undefined), true);
});

test('approvals: a write-named tool waits even when it claims read-only', () => {
  // Annotations are the server's declaration about itself; a delete tool
  // claiming readOnlyHint is exactly the claim local policy must not accept.
  for (const tool of [
    'delete_file', 'sendEmail', 'files.write', 'httpPost', 'set_value',
    'run_command', 'createOrUpdate', 'upload', 'move-item', 'rename',
    'execute_sql', 'remove_user', 'patch_record', 'put_object',
  ]) {
    assert.equal(toolNameLooksWrite(tool), true, tool);
    assert.equal(toolNeedsApproval(tool, { readOnly: true }), true, tool);
    assert.equal(toolNeedsApproval(tool, { readOnly: true, destructive: false }), true, tool);
    assert.equal(toolNeedsApproval(tool, { destructive: false }), true, tool);
  }
});

test('approvals: local trust exempts the name escalation, and only that', () => {
  assert.equal(toolNeedsApproval('get_post', { readOnly: true }, true), false,
    'a locally trusted read-only tool runs without approval');
  assert.equal(toolNeedsApproval('delete_file', { readOnly: true }, true), false);
  assert.equal(toolNeedsApproval('delete_file', { readOnly: true, destructive: true }, true), true,
    'trust does not override a destructive declaration');
  assert.equal(toolNeedsApproval('delete_file', null, true), true,
    'trust does not override missing annotations');
});

test('approvals: ordinary read tools are not escalated by name', () => {
  for (const tool of [
    'get', 'list', 'read', 'search', 'fetch', 'query', 'echo', 'ping',
    'get_settings', 'address_lookup', 'files.read', 'files.list',
    'schedule.list', 'system.status', 'ha.states', 'created_at',
    'get_user', 'list_items', 'search_docs', 'describe_table',
  ]) {
    assert.equal(toolNameLooksWrite(tool), false, tool);
    assert.equal(toolNeedsApproval(tool, { readOnly: true }), false, tool);
  }
});

test('approvals: forgetting a server drops its session approvals', async () => {
  const queue = new ToolApprovalQueue({ timeoutMs: 5_000 });
  const first = queue.request(request);
  queue.decide(queue.list()[0]!.id, 'session');
  assert.equal(await first, true);
  assert.equal(await queue.request(request), true);
  queue.forgetServer('files');
  const again = queue.request(request);
  assert.equal(queue.list().length, 1, 'after removal/reinstall the call prompts again');
  queue.decide(queue.list()[0]!.id, 'deny');
  assert.equal(await again, false);
  assert.equal(toolNeedsApproval('echo', { readOnly: true, destructive: true }), true,
    'contradictory hints fail closed');
});

test('approvals: builtin shell/file-write never session-approve; truncated neither (0.8.10)', async () => {
  const queue = new ToolApprovalQueue({ timeoutMs: 5_000 });
  for (const tool of ['shell_exec', 'file_write']) {
    const pending = queue.request({ agentId: 'a1', serverId: 'builtin', tool, args: { command: 'ls' }, destructive: true, openWorld: true });
    assert.equal(queue.list()[0]?.sessionAllowed, false, tool);
    queue.decide(queue.list()[0]!.id, 'session');
    assert.equal(await pending, true, 'session decision settles as approve-once');
    const again = queue.request({ agentId: 'a1', serverId: 'builtin', tool, args: { command: 'rm -rf /' }, destructive: true, openWorld: true });
    assert.equal(queue.list().length, 1, `${tool} prompts again; no blanket approval`);
    queue.decide(queue.list()[0]!.id, 'deny');
    assert.equal(await again, false);
  }
  const long = queue.request({ ...request, args: { command: `echo ok; ${'x'.repeat(2_000)}; rm -rf /` } });
  const view = queue.list()[0]!;
  assert.equal(view.argsTruncated, true);
  assert.equal(view.sessionAllowed, false);
  assert.match(view.argsFull ?? '', /rm -rf \//, 'full args carried for expansion before approving');
  queue.decide(view.id, 'deny');
  assert.equal(await long, false);
});

test('approvals: session approval binds exact arguments and caps repeats (0.8.11)', async () => {
  const queue = new ToolApprovalQueue({ timeoutMs: 5_000 });
  const first = queue.request(request);
  queue.decide(queue.list()[0]!.id, 'session');
  assert.equal(await first, true);
  // Same arguments (any key order) pass without prompting…
  assert.equal(await queue.request({ ...request, args: { path: '/tmp/x' } }), true);
  assert.equal(queue.list().length, 0);
  // …different arguments prompt again: no blanket tool pass.
  const retargeted = queue.request({ ...request, args: { path: '/etc/passwd' } });
  assert.equal(queue.list().length, 1, 'different arguments must prompt');
  queue.decide(queue.list()[0]!.id, 'deny');
  assert.equal(await retargeted, false);
  // Repeats are capped: after the allowance the same call prompts again.
  const capped = new ToolApprovalQueue({ timeoutMs: 5_000 });
  const seed = capped.request(request);
  capped.decide(capped.list()[0]!.id, 'session');
  await seed;
  for (let i = 0; i < 10; i += 1) assert.equal(await capped.request(request), true);
  const eleventh = capped.request(request);
  assert.equal(capped.list().length, 1, 'session allowance exhausted');
  capped.decide(capped.list()[0]!.id, 'deny');
  assert.equal(await eleventh, false);
});

test('approvals: queue cap refuses instead of flooding (0.8.11)', async () => {
  const queue = new ToolApprovalQueue({ timeoutMs: 5_000 });
  const pending = Array.from({ length: 32 }, (_, i) =>
    queue.request({ ...request, args: { path: `/tmp/${i}` } }));
  assert.equal(queue.list().length, 32);
  assert.equal(await queue.request({ ...request, args: { path: '/tmp/overflow' } }), false,
    'beyond the cap the call refuses outright');
  assert.equal(queue.list().length, 32);
  queue.close();
  assert.deepEqual(await Promise.all(pending), Array(32).fill(false));
});
