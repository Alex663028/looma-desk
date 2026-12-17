// The real-provider smoke can be recorded once and replayed without a network or
// a real key. These tests drive the script as a child process against a local
// fake OpenAI endpoint, then close the endpoint and replay the cassette with a
// different dummy key: any provider request during replay would fail, and the
// stored cassette must never contain the key or request headers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(root, 'scripts', 'smoke-model-real.mjs');
const model = 'fake-live-model';

function runSmoke(env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    LOOMA_LIVE_API_KEY: '',
    LOOMA_LIVE_BASE_URL: '',
    LOOMA_LIVE_MODEL: '',
    LOOMA_LIVE_LABEL: '',
    LOOMA_LIVE_RECORD: '',
    LOOMA_LIVE_REPLAY: '',
    ...env,
  };
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [script], { cwd: root, env: childEnv });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', rejectRun);
    child.on('close', (code) => resolveRun({ status: code, stdout, stderr }));
  });
}

test('live smoke: a recorded provider pass replays without network or the original key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-live-replay-'));
  const cassette = join(dir, 'cassette.json');
  const recordKey = 'record-secret-key-123456';
  const replayKey = 'replay-dummy-key-abcdef';
  const seen: string[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => { raw += chunk.toString('utf8'); });
    req.on('end', () => {
      seen.push(`${req.method ?? ''} ${req.url ?? ''}`);
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: model }] }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const payload = JSON.parse(raw || '{}') as { stream?: boolean };
        if (payload.stream === true) {
          const events = [
            { model, choices: [{ delta: { content: 'LOOMA LIVE OK' }, finish_reason: null }] },
            { model, choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 4 } },
          ];
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          model,
          choices: [{ message: { content: 'pong' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 1 },
        }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });

  try {
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('fake provider has no port');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;

    const record = await runSmoke({
      LOOMA_LIVE_API_KEY: recordKey,
      LOOMA_LIVE_BASE_URL: baseUrl,
      LOOMA_LIVE_MODEL: model,
      LOOMA_LIVE_LABEL: 'Fake Provider',
      LOOMA_LIVE_RECORD: cassette,
    });
    assert.equal(record.status, 0, `${record.stderr}\n${record.stdout}`);
    assert.match(record.stdout, /MODEL REAL SMOKE: PASS/);
    assert.equal(record.stdout.includes(recordKey), false, 'report must not contain the key');
    assert.ok(existsSync(cassette));
    assert.deepEqual(seen, [
      'GET /v1/models',
      'POST /v1/chat/completions',
      'POST /v1/chat/completions',
    ]);

    await new Promise<void>((resolveClose, rejectClose) => {
      server.close((error) => (error ? rejectClose(error) : resolveClose()));
    });

    const text = readFileSync(cassette, 'utf8');
    const parsed = JSON.parse(text) as { version: number; exchanges: { method: string; status: number }[] };
    assert.equal(parsed.version, 1);
    assert.equal(parsed.exchanges.length, 3);
    assert.equal(parsed.exchanges[0]!.method, 'GET');
    assert.equal(parsed.exchanges[1]!.status, 200);
    assert.equal(text.includes(recordKey), false, 'cassette must not store the original key');
    assert.equal(/authorization/i.test(text), false, 'cassette must not store request headers');

    const replay = await runSmoke({
      LOOMA_LIVE_API_KEY: replayKey,
      LOOMA_LIVE_BASE_URL: baseUrl,
      LOOMA_LIVE_MODEL: model,
      LOOMA_LIVE_LABEL: 'Fake Provider',
      LOOMA_LIVE_REPLAY: cassette,
    });
    assert.equal(replay.status, 0, `${replay.stderr}\n${replay.stdout}`);
    assert.match(replay.stdout, /MODEL REAL SMOKE: PASS/);
    assert.equal(replay.stdout.includes(replayKey), false, 'report must not contain the key');
    const statusAt = replay.stdout.lastIndexOf('\nMODEL REAL SMOKE:');
    assert.ok(statusAt > 0);
    const report = JSON.parse(replay.stdout.slice(0, statusAt)) as {
      mode: string;
      providerHttpCalls: number;
      checks: Record<string, boolean>;
    };
    assert.equal(report.mode, 'replay');
    assert.equal(report.providerHttpCalls, 3);
    assert.ok(Object.values(report.checks).every(Boolean), JSON.stringify(report.checks));
  } finally {
    if (server.listening) {
      await new Promise<void>((resolveClose) => { server.close(() => resolveClose()); });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('live smoke: record and replay are mutually exclusive and a malformed cassette is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looma-live-replay-'));
  const cassette = join(dir, 'cassette.json');
  const key = 'dummy-key-for-validation';
  const baseEnv = {
    LOOMA_LIVE_API_KEY: key,
    LOOMA_LIVE_BASE_URL: 'http://127.0.0.1:1/v1',
    LOOMA_LIVE_MODEL: model,
  };
  try {
    const both = await runSmoke({ ...baseEnv, LOOMA_LIVE_RECORD: cassette, LOOMA_LIVE_REPLAY: cassette });
    assert.equal(both.status, 1);
    assert.match(both.stderr, /mutually exclusive/);

    writeFileSync(cassette, '{"version":1,"exchanges":[{"method":"GET"}]}\n', 'utf8');
    const malformed = await runSmoke({ ...baseEnv, LOOMA_LIVE_REPLAY: cassette });
    assert.equal(malformed.status, 1);
    assert.match(malformed.stderr, /malformed exchange/);
    assert.equal(malformed.stdout, '');
    assert.equal(malformed.stderr.includes(key), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
