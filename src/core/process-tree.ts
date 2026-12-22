// Stopping an external child process and everything it started.
//
// Killing only the direct child leaves grandchildren behind: a plugin or MCP
// server that spawned a helper keeps that helper running after the person
// pressed stop, disabled the server, or removed it — holding files, ports and
// whatever access the helper was given. Revoke has to mean the whole tree.
//
// POSIX: children are spawned detached, so the child leads its own process
// group and a negative pid signals the group. Windows has no process groups in
// this sense; taskkill /T walks the tree by parent pid.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

/** Spawn options that make the child a process-group leader where that exists. */
export function processGroupSpawnOptions(platform: NodeJS.Platform = process.platform): { detached: boolean } {
  return { detached: platform !== 'win32' };
}

/** Kills the child and its descendants. Safe to call on an already-dead child. */
export function killProcessTree(
  child: Pick<ChildProcess, 'pid' | 'kill'>,
  platform: NodeJS.Platform = process.platform,
  spawnImpl: typeof spawn = spawn,
): void {
  const pid = child.pid;
  if (platform === 'win32') {
    if (pid !== undefined) {
      try {
        const killer = spawnImpl('taskkill', ['/PID', String(pid), '/T', '/F'], {
          shell: false,
          windowsHide: true,
          stdio: 'ignore',
        });
        // A taskkill that cannot even start must not take the host down with
        // an unhandled error event, and must not leave the child running:
        // fall back to killing the direct child.
        killer.on('error', () => {
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
        });
        killer.unref();
        return;
      } catch { /* fall through to the direct kill */ }
    }
  } else if (pid !== undefined) {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch { /* group already gone; fall through */ }
  }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}
