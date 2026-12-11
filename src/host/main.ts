// Headless entry point. Proves the application host works without Electron.
// The Electron main process in src/shell/main.ts uses the same AppHost.dispatch.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from './app-host.ts';
import { IPC_CHANNELS } from '../contracts/ipc.ts';

// Uses a real temp SQLite file so the save → close → reopen path is genuine.
export async function runHeadlessSmoke(dbPath?: string): Promise<string[]> {
  const owned = dbPath === undefined;
  const dir = owned ? mkdtempSync(join(tmpdir(), 'looma-smoke-')) : '';
  const path = dbPath ?? join(dir, 'state.sqlite');
  const lines: string[] = [];
  const host = new AppHost({ dbPath: path });
  const info = await host.dispatch(IPC_CHANNELS.appInfo, undefined);
  lines.push(`app: ${JSON.stringify(info)}`);

  const a = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Writer', persona: 'writes' });
  const b = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Coder', persona: 'codes' });
  const c = await host.dispatch(IPC_CHANNELS.agentCreate, { displayName: 'Reviewer', persona: 'reviews' });
  const ids = [a, b, c].map((x) => (x as { id: string }).id);
  lines.push(`agents: ${ids.length}`);

  const g = await host.dispatch(IPC_CHANNELS.groupCreate, { title: 'Product room', agentIds: ids });
  const groupId = (g as { id: string }).id;
  const round = await host.dispatch(IPC_CHANNELS.groupRunRound, {
    groupId, eventId: 'evt-smoke-1', body: 'Ship the release',
  }) as { messages: unknown[]; reason: string };
  lines.push(`round: ${round.messages.length} messages, reason=${round.reason}`);

  host.save();
  lines.push(`saved: ${host.db.count('agents')} agents, ${host.db.count('messages')} messages`);

  const reopened = new AppHost({ dbPath: path });
  reopened.restore();
  lines.push(`restored: ${reopened.roster.list().length} agents, ${reopened.engine.history(groupId).length} messages`);
  reopened.close();
  host.close();
  if (owned) rmSync(dir, { recursive: true, force: true });
  return lines;
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href;
if (isMain) {
  const lines = await runHeadlessSmoke();
  for (const l of lines) console.log(l);
}
