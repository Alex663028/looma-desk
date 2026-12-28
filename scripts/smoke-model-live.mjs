// Live model integration check. Starts its own host and a fake OpenAI-compatible
// endpoint, so it runs with a single command and touches nothing real:
//
//   node scripts/smoke-model-live.mjs
//
// It proves the whole path: provider registration, price lookup, probing, per-agent
// binding, a real HTTP call, and that reported token counts turn into the right cost.
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../src/host/app-host.ts';
import { WebServer } from '../src/host/web-server.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';
import { generateLocalToken } from '../src/host/local-auth.ts';

const workDir = mkdtempSync(join(tmpdir(), 'looma-model-'));
let httpCalls = 0;

// A fake provider that answers like OpenAI and reports usage we can check by hand.
const fake = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(Buffer.from(c)));
  req.on('end', () => {
    httpCalls += 1;
    const body = JSON.stringify({
      model: 'gpt-4o-mini',
      choices: [{ message: { content: 'LIVE MODEL ANSWER from the provider' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 500, completion_tokens: 120 },
    });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const fakePort = fake.address().port;

const host = new AppHost({ dbPath: join(workDir, 'state.sqlite') });
// The local API now requires a per-launch token; the smoke supplies its own.
const localToken = generateLocalToken();
const ui = new WebServer(host, { staticDir: join(process.cwd(), 'dist', 'renderer'), port: 0, localToken });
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

const report = {};
try {
  // 1. store a key (memory only) and register a provider pointing at the fake
  await invoke(IPC_CHANNELS.credentialSet, { ref: 'default', secret: 'sk-live-test', confirm: true });
  const prov = await invoke(IPC_CHANNELS.providerAdd, {
    label: 'Live Fake',
    protocol: 'openai-chat',
    baseUrl: `http://127.0.0.1:${fakePort}/v1`,
    credentialRef: 'default',
    local: true,
  });

  // 2. the model's price must resolve from the declared table
  await invoke(IPC_CHANNELS.modelAdd, { providerId: prov.providerId, model: 'gpt-4o-mini' });
  const models = await invoke(IPC_CHANNELS.modelList, undefined);
  report.model = models.models[0];

  // 3. probe over real HTTP
  report.probe = await invoke(IPC_CHANNELS.providerTest, {
    providerId: prov.providerId, model: 'gpt-4o-mini',
  });

  // 4. two agents: one bound to the model, one left on the offline mock
  const a1 = await invoke(IPC_CHANNELS.agentCreate, { displayName: 'Real', persona: 'be useful' });
  const a2 = await invoke(IPC_CHANNELS.agentCreate, { displayName: 'Stub', persona: 'stub' });
  await invoke(IPC_CHANNELS.agentBindModel, {
    agentId: a1.id, providerId: prov.providerId, model: 'gpt-4o-mini',
  });
  report.bindings = Object.keys((await invoke(IPC_CHANNELS.agentBindings, undefined)).bindings).length;

  // 5. one round: only the bound agent may reach the network
  const group = await invoke(IPC_CHANNELS.groupCreate, { title: 'Live room', agentIds: [a1.id, a2.id] });
  const round = await invoke(IPC_CHANNELS.groupRunRound, {
    groupId: group.id, eventId: 'live-1', body: 'Say something',
  });
  report.round = { reason: round.reason, messages: round.messages.length };

  const real = round.messages.find((m) => m.body.includes('LIVE MODEL ANSWER'));
  report.realAnswerFromProvider = real ? real.body : null;
  report.realUsage = real ? real.usage : null;
  report.mockAgentStillWorks = round.messages.some((m) => m.body.includes('reply #'));

  // 6. cost must equal price x tokens, not a guess
  const expected = (500 / 1_000_000) * 0.15 + (120 / 1_000_000) * 0.6;
  report.costCheck = {
    expected: Number(expected.toFixed(8)),
    actual: real ? Number(real.usage.cost.toFixed(8)) : null,
    matches: real ? Math.abs(real.usage.cost - expected) < 1e-12 : false,
  };

  report.ledgerTotal = (await invoke(IPC_CHANNELS.usageSummary, undefined)).total;
  report.providerHttpCalls = httpCalls;

  console.log(JSON.stringify(report, null, 2));
  const ok = report.realAnswerFromProvider
    && report.mockAgentStillWorks
    && report.costCheck.matches
    && report.probe.ok;
  console.log(`\nMODEL SMOKE: ${ok ? 'PASS' : 'FAIL'}`);
  if (!ok) process.exitCode = 1;
} catch (e) {
  console.error('MODEL SMOKE FAILED:', e instanceof Error ? e.message : e);
  console.error(e instanceof Error ? e.stack : '');
  process.exitCode = 1;
} finally {
  await ui.stop();
  host.close();
  await new Promise((r) => fake.close(r));
  rmSync(workDir, { recursive: true, force: true });
}
