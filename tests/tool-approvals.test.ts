// The destructive-call approval queue: explicit allow only, everything else no.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolApprovalQueue, toolNeedsApproval } from '../src/core/mcp/tool-approvals.ts';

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
  assert.equal(toolNeedsApproval({ readOnly: true }), false);
  assert.equal(toolNeedsApproval({ readOnly: false, destructive: false }), false);
  assert.equal(toolNeedsApproval({ destructive: true }), true);
  assert.equal(toolNeedsApproval({ readOnly: false }), true);
  assert.equal(toolNeedsApproval(null), true);
  assert.equal(toolNeedsApproval(undefined), true);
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
  assert.equal(toolNeedsApproval({ readOnly: true, destructive: true }), true,
    'contradictory hints fail closed');
});
