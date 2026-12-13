// Real-provider live check. Unlike scripts/smoke-model-live.mjs (which starts a
// local fake endpoint), this script talks to the provider named by the environment
// and therefore needs a real key:
//
//   LOOMA_LIVE_API_KEY=... LOOMA_LIVE_BASE_URL=https://... LOOMA_LIVE_MODEL=... \
//     node scripts/smoke-model-real.mjs
//
// The key is read from the environment only. It is held by the host's in-memory
// credential store, never written to disk, and scrubbed from everything this
// script prints. Put the values in your shell (or a local, git-ignored file that
// exports them); never commit them.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../src/host/app-host.ts';
import { WebServer } from '../src/host/web-server.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { generateLocalToken } from '../src/host/local-auth.ts';

const apiKey = (process.env['LOOMA_LIVE_API_KEY'] ?? '').trim();
const baseUrl = (process.env['LOOMA_LIVE_BASE_URL'] ?? '').trim();
const model = (process.env['LOOMA_LIVE_MODEL'] ?? '').trim();
const label = (process.env['LOOMA_LIVE_LABEL'] ?? 'Live Provider').trim();

if (!apiKey || !baseUrl || !model) {
  console.error('MODEL REAL SMOKE: set LOOMA_LIVE_API_KEY, LOOMA_LIVE_BASE_URL and LOOMA_LIVE_MODEL.');
  process.exit(1);
}

/** Nothing this script prints may contain the key. */
const redact = (value) => String(value).split(apiKey).join('[redacted]');

const workDir = mkdtempSync(join(tmpdir(), 'looma-model-real-'));
let httpCalls = 0;
const countingFetch = (...args) => {
  httpCalls += 1;
  return fetch(...args);
};

const host = new AppHost({ dbPath: join(workDir, 'state.sqlite'), fetchImpl: countingFetch });
const localToken = generateLocalToken();
const ui = new WebServer(host, {
  staticDir: join(process.cwd(), 'dist', 'renderer'),
  port: 0,
  localToken,
});
const uiAddr = await ui.start();

async function invoke(channel, payload) {
  const r = await fetch(`http://127.0.0.1:${uiAddr.port}/api/invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-looma-local-token': localToken },
    body: JSON.stringify({ channel, payload }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`${channel}: ${j.error}`);
  return j.result;
}

const report = { provider: { label, baseUrl, protocol: 'openai-chat', model } };
const checks = {};
try {
  // 1. The key goes into the in-memory store; the provider config carries only a ref.
  await invoke(IPC_CHANNELS.credentialSet, { ref: 'live', secret: apiKey });
  const prov = await invoke(IPC_CHANNELS.providerAdd, {
    label,
    protocol: 'openai-chat',
    baseUrl,
    credentialRef: 'live',
    local: false,
  });

  // 2. The same discovery path the add-provider form uses must list the model.
  const discovery = await invoke(IPC_CHANNELS.modelDiscover, { providerId: prov.providerId });
  checks.discoveryOk = discovery.ok === true;
  checks.modelListed = Array.isArray(discovery.models) && discovery.models.includes(model);
  report.discovery = {
    ok: discovery.ok,
    count: Array.isArray(discovery.models) ? discovery.models.length : 0,
    modelListed: checks.modelListed,
    sample: Array.isArray(discovery.models) ? discovery.models.slice(0, 8) : [],
    detail: discovery.detail ?? '',
  };
  if (!checks.discoveryOk) throw new Error(`discovery failed: ${discovery.detail ?? 'unknown'}`);

  // 3. Register the model and probe it over real HTTP.
  await invoke(IPC_CHANNELS.modelAdd, { providerId: prov.providerId, model });
  const probe = await invoke(IPC_CHANNELS.providerTest, { providerId: prov.providerId, model });
  checks.probeOk = probe.ok === true;
  report.probe = {
    ok: probe.ok,
    latencyMs: probe.latencyMs,
    priceKnown: probe.priceKnown,
    detail: redact(probe.detail),
  };

  // 4. One bound agent must reach the provider; one unbound agent must still work offline.
  const real = await invoke(IPC_CHANNELS.agentCreate, {
    displayName: 'Live Agent',
    persona: 'Answer briefly and literally.',
  });
  const stub = await invoke(IPC_CHANNELS.agentCreate, { displayName: 'Offline Agent', persona: 'stub' });
  await invoke(IPC_CHANNELS.agentBindModel, {
    agentId: real.id,
    providerId: prov.providerId,
    model,
  });
  const group = await invoke(IPC_CHANNELS.groupCreate, {
    title: 'Real provider room',
    agentIds: [real.id, stub.id],
  });
  const round = await invoke(IPC_CHANNELS.groupRunRound, {
    groupId: group.id,
    eventId: 'real-live-1',
    body: 'Reply with exactly: LOOMA LIVE OK',
  });

  const realMessage = round.messages.find(
    (m) => m.author?.kind === 'agent' && m.author.agentId === real.id,
  ) ?? round.messages.find((m) => m.body?.includes('LOOMA'));
  const stubMessage = round.messages.find(
    (m) => m.author?.kind === 'agent' && m.author.agentId === stub.id,
  );

  checks.realAnswer = !!realMessage && typeof realMessage.body === 'string' && realMessage.body.trim().length > 0;
  checks.realTokens = !!realMessage?.usage && realMessage.usage.tokensIn > 0 && realMessage.usage.tokensOut > 0;
  checks.mockFallback = !!stubMessage && stubMessage.body.includes('reply #');
  report.round = {
    reason: round.reason,
    messages: round.messages.length,
    realAnswer: realMessage ? {
      chars: realMessage.body.length,
      preview: realMessage.body.slice(0, 120),
      usage: realMessage.usage,
    } : null,
    mockFallback: stubMessage ? stubMessage.body.slice(0, 80) : null,
  };

  // 5. The ledger must have counted the provider's own token numbers.
  const summary = await invoke(IPC_CHANNELS.usageSummary, undefined);
  checks.ledgerTokens = summary.total.tokensIn > 0 && summary.total.tokensOut > 0;
  report.ledger = summary.total;
  report.providerHttpCalls = httpCalls;

  const ok = Object.values(checks).every(Boolean);
  report.checks = checks;
  const out = JSON.stringify(report, null, 2);
  if (out.includes(apiKey)) throw new Error('refusing to print a report that contains the key');
  console.log(out);
  console.log(`\nMODEL REAL SMOKE: ${ok ? 'PASS' : 'FAIL'}`);
  if (!ok) process.exitCode = 1;
} catch (e) {
  console.error('MODEL REAL SMOKE FAILED:', redact(e instanceof Error ? e.message : e));
  console.error(redact(e instanceof Error ? e.stack ?? '' : ''));
  process.exitCode = 1;
} finally {
  await ui.stop();
  host.close();
  rmSync(workDir, { recursive: true, force: true });
}
