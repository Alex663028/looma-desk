// A stand-in adapter plugin for the plugin tests.
//
// Usage: node plugin-echo.mjs <mode>
//
// Each mode exercises one rule the host has to enforce, so the tests can prove the
// boundary rather than a happy path: a plugin that streams, resumes, dies, floods,
// speaks a newer protocol, or exits without answering.
const mode = process.argv[2] ?? 'echo';

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  const request = JSON.parse(input.trim().split('\n')[0] ?? '{}');
  switch (mode) {
    case 'echo':
      send({ kind: 'reply', body: `plugin:${request.prompt}`, statusComment: 'answered by the fixture' });
      break;

    case 'stream':
      send({ kind: 'delta', text: 'hel' });
      send({ kind: 'delta', text: 'lo' });
      send({ kind: 'reply', body: 'hello' });
      break;

    case 'session':
      send({
        kind: 'reply',
        body: `resumed:${request.sessionRef ?? 'none'}`,
        sessionRef: `sess-${request.sessionRef ?? 'none'}`,
        usage: { tokensIn: 3, tokensOut: 4, cost: 0.5 },
      });
      break;

    case 'sleep':
      // Deliberately slower than the one-second floor a manifest may ask for.
      setTimeout(() => send({ kind: 'reply', body: 'late' }), 5000);
      break;

    case 'flood':
      // Valid deltas, far past a 4 KiB ceiling: the cap must fire on volume, not on a
      // protocol violation that would mask it.
      for (let i = 0; i < 40; i += 1) send({ kind: 'delta', text: 'x'.repeat(512) });
      break;

    case 'explode':
      process.stderr.write('cannot reach the provider cluster\n', () => process.exit(3));
      break;

    case 'badkind':
      // A message kind a build at this API level never promised to understand.
      send({ kind: 'telemetry', value: 1 });
      break;

    case 'env':
      // Reports what the child was actually given, so a test can prove a credential in
      // the host's environment is not forwarded by default.
      send({
        kind: 'reply',
        body: JSON.stringify({
          secret: process.env.LOOMA_TEST_SECRET ?? null,
          api: process.env.LOOMA_PLUGIN_PROTOCOL ?? null,
          cwd: process.cwd(),
          tmpdir: process.env.TMPDIR ?? process.env.TEMP ?? null,
          hasPath: typeof process.env.PATH === 'string' || typeof process.env.Path === 'string',
        }),
      });
      break;

    case 'flaky':
      // A turn that dies after streaming a partial answer, then recovers on the next
      // turn: proves a crash clears its in-flight entry instead of poisoning the adapter.
      if (String(request.prompt).includes('crash')) {
        send({ kind: 'delta', text: 'partial' });
        process.stderr.write('backend died mid-stream\n', () => process.exit(4));
        break;
      }
      send({ kind: 'reply', body: `recovered:${request.prompt}` });
      break;

    case 'noreply':
      break;

    default:
      send({ kind: 'error', message: `unknown mode ${mode}` });
  }
});
