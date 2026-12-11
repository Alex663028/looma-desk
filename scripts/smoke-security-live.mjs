// Live verification for the three security additions.
//
//   node scripts/smoke-security-live.mjs
//
// Starts a real host and a real TLS gateway, then proves over the wire that:
//   - the local JSON API refuses requests without the per-launch token
//   - /pair is rate limited and locks out a persistent attacker
//   - the context budget trims a long conversation and reports what it dropped
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../src/host/app-host.ts';
import { WebServer } from '../src/host/web-server.ts';
import { SecureGateway } from '../src/host/secure-gateway.ts';
import { RemoteAccess } from '../src/core/remote/remote-access.ts';
import { loadOrCreateTls } from '../src/host/tls-context.ts';
import { generateLocalToken } from '../src/host/local-auth.ts';
import { generateIdentity, serializeIdentity } from '../src/core/remote/device-identity.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { selectContext, describeSelection } from '../src/core/conversation/context-budget.ts';

const workDir = mkdtempSync(join(tmpdir(), 'looma-security-'));
const report = {};
let failures = 0;

function check(name, ok, detail = '') {
  if (!ok) failures += 1;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

const host = new AppHost({ dbPath: join(workDir, 'state.sqlite') });
const localToken = generateLocalToken();
const ui = new WebServer(host, {
  staticDir: join(process.cwd(), 'dist', 'renderer'),
  port: 0,
  localToken,
});
const addr = await ui.start();
const base = `http://127.0.0.1:${addr.port}`;

try {
  // ---- 1. local API token --------------------------------------------------
  console.log('\n[1] local API authentication');
  const noToken = await fetch(`${base}/api/invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ channel: IPC_CHANNELS.agentList, payload: undefined }),
  });
  check('unauthenticated request is refused', noToken.status === 401, `status ${noToken.status}`);

  const wrongToken = await fetch(`${base}/api/invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-looma-local-token': 'not-the-token' },
    body: JSON.stringify({ channel: IPC_CHANNELS.agentList, payload: undefined }),
  });
  check('wrong token is refused', wrongToken.status === 401, `status ${wrongToken.status}`);

  const goodToken = await fetch(`${base}/api/invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-looma-local-token': localToken },
    body: JSON.stringify({ channel: IPC_CHANNELS.agentList, payload: undefined }),
  });
  check('correct token is accepted', goodToken.status === 200, `status ${goodToken.status}`);

  // The shell must NOT carry the token: it is served to anyone who asks, so a token
  // inside it is readable by every local process. The renderer receives it in the URL
  // fragment instead, which browsers never transmit to a server.
  const shell = await fetch(`${base}/`);
  const html = await shell.text();
  check('app shell does not embed the token', !html.includes('__LOOMA_LOCAL_TOKEN__') && !html.includes(localToken));
  check('app shell answers under a content security policy', Boolean(shell.headers.get('content-security-policy')));

  // ---- 2. pairing rate limit ----------------------------------------------
  console.log('\n[2] pairing rate limiting');
  const identity = generateIdentity();
  const tls = await loadOrCreateTls({ dir: join(workDir, 'tls'), extraNames: ['127.0.0.1'] });
  const remote = new RemoteAccess();
  remote.enable();
  const gateway = new SecureGateway(host, remote, identity, {
    host: '127.0.0.1',
    port: 0,
    tls,
    staticDir: join(process.cwd(), 'dist', 'renderer'),
  });
  const gatewayAddr = await gateway.start();
  const gwBase = `https://127.0.0.1:${gatewayAddr.port}`;
  // The gateway uses a locally generated certificate.
  const originalTls = process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
  process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';

  const statuses = [];
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const response = await fetch(`${gwBase}/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'WRONG-CODE', label: 'attacker', publicKey: serializeIdentity(identity.publicKey) }),
    });
    statuses.push(response.status);
    if (response.status === 429) break;
  }
  const saw429 = statuses.includes(429);
  check('repeated bad pairing is eventually rate limited', saw429, `statuses ${statuses.join(',')}`);
  report.pairStatuses = statuses;

  process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = originalTls ?? '';

  // ---- 3. context budget ---------------------------------------------------
  console.log('\n[3] long-context token budget');
  const a1 = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Ada', persona: 'p' });
  const a2 = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Bo', persona: 'p' });
  const group = await host.dispatch(IPC_CHANNELS.groupCreate, {
    title: 'Long', agentIds: [a1.id, a2.id],
  });

  const names = { [a1.id]: 'Ada', [a2.id]: 'Bo' };
  const history = Array.from({ length: 200 }, (_, i) => ({
    id: `m${i}`, eventId: `e${i}`, groupId: group.id,
    author: i % 2 === 0 ? { kind: 'human' } : { kind: 'agent', agentId: a1.id },
    body: 'x'.repeat(400), kind: 'text', replyTo: null, mentions: [],
    createdAt: i, usage: null, inert: false,
  }));

  const trimmed = selectContext(history, names, { maxTokens: 2000, keepRecent: 4, reserveForReply: 500 });
  check('a long history is trimmed', trimmed.dropped > 0, `${trimmed.dropped} dropped`);
  check('the newest message is always kept', trimmed.messages[trimmed.messages.length - 1]?.id === 'm199');
  check('the selection fits the budget', trimmed.estimatedTokens <= 2000, `${trimmed.estimatedTokens} tokens`);
  check('trimming is reported to the user', /trimmed/.test(describeSelection(trimmed)), describeSelection(trimmed));

  report.localTokenLength = localToken.length;
  report.contextBudget = {
    dropped: trimmed.dropped,
    tokens: trimmed.estimatedTokens,
    summary: describeSelection(trimmed),
  };

  await gateway.stop();
  console.log('\n' + JSON.stringify(report, null, 2));
  console.log(`\nSECURITY SMOKE: ${failures === 0 ? 'PASS' : `FAIL (${failures})`}`);
  if (failures > 0) process.exitCode = 1;
} catch (e) {
  console.error('SECURITY SMOKE FAILED:', e instanceof Error ? e.message : e);
  console.error(e instanceof Error ? e.stack : '');
  process.exitCode = 1;
} finally {
  await ui.stop();
  host.close();
  rmSync(workDir, { recursive: true, force: true });
}
