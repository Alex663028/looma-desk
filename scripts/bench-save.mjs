// Persistence benchmark. Kept in the repository because the cost of save() is a
// real product property: it runs after every mutation, so a quadratic save freezes
// the app on long conversations.
//
//   node scripts/bench-save.mjs
//
// Reports the average and worst save() time as the transcript grows. The expected
// shape is flat: roughly constant regardless of how many messages exist.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../src/host/app-host.ts';
import { IPC_CHANNELS } from '../src/contracts/ipc.ts';

const dir = mkdtempSync(join(tmpdir(), 'looma-bench-'));
const host = new AppHost({ dbPath: join(dir, 'state.sqlite') });

const a1 = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'A', persona: 'a' });
const a2 = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'B', persona: 'b' });
const group = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Bench', agentIds: [a1.id, a2.id] });

const list = host.engine.timelines.get(group.id) ?? [];
host.engine.timelines.set(group.id, list);

console.log('total msgs | avg save ms | worst save ms | rows written');
let totalMs = 0;
let worst = 0;
const marks = new Set([100, 200, 400, 800, 1600]);

for (let i = 1; i <= 1600; i += 1) {
  list.push({
    id: `m${i}`, eventId: `e${i}`, groupId: group.id,
    author: i % 2 === 0 ? { kind: 'human' } : { kind: 'agent', agentId: a1.id },
    body: `message ${i}`, kind: 'text', replyTo: null, mentions: [],
    createdAt: i, usage: null, inert: false,
  });
  const started = performance.now();
  const written = host.save();
  const elapsed = performance.now() - started;
  totalMs += elapsed;
  if (elapsed > worst) worst = elapsed;

  if (marks.has(i)) {
    console.log(
      `${String(i).padStart(10)} | ${(totalMs / i).toFixed(2).padStart(11)} | `
      + `${worst.toFixed(1).padStart(13)} | ${written}`,
    );
    worst = 0;
  }
}

host.close();
rmSync(dir, { recursive: true, force: true });
