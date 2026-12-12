// Runtime capability check for the storage layer.
//
// Everything in this application persists through Node's *built-in* SQLite
// (`node:sqlite`). That module ships from Node 22.5 onward; before it, importing the
// host throws `ERR_UNKNOWN_BUILTIN_MODULE` from inside a dependency of `AppHost`,
// which surfaces as a stack trace with no hint about what to do. Since the failure
// mode is "the program will not start at all", it is worth one honest sentence.
//
// There is no native fallback on purpose: a prebuilt `better-sqlite3` would mean a
// compiled addon per Electron ABI, which is the exact thing this project avoids.

export interface RuntimeReport {
  ok: boolean;
  node: string;
  electron: string | null;
  message: string;
}

export const SQLITE_MIN_NODE = '22.5.0';

type Versions = Record<string, string | undefined>;

const probeDefault = (): boolean => {
  // `process.getBuiltinModule` works in both the ESM source run and the CommonJS
  // Electron bundle; `createRequire(import.meta.url)` would break the latter, and a
  // bare `require` would break the former.
  const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof getBuiltin !== 'function') return false;
  const mod = getBuiltin('node:sqlite') as { DatabaseSync?: unknown } | undefined;
  return typeof mod?.DatabaseSync === 'function';
};

export function inspectSqlite(versions: Versions = process.versions, probe: () => boolean = probeDefault): RuntimeReport {
  const node = versions['node'] ?? 'unknown';
  const electron = versions['electron'] ?? null;
  const runtime = electron ? `Electron ${electron} (Node ${node})` : `Node ${node}`;

  let ok = false;
  try {
    ok = probe();
  } catch {
    ok = false;
  }
  if (ok) return { ok: true, node, electron, message: `node:sqlite available on ${runtime}` };

  return {
    ok: false,
    node,
    electron,
    message:
      `node:sqlite is missing on this runtime (${runtime}). ` +
      `Looma Desk stores all state in SQLite through Node's built-in module and ships ` +
      `no native addon, so a source run needs Node ${SQLITE_MIN_NODE} or newer. ` +
      `The packaged desktop build embeds a compatible runtime; prefer it over changing ` +
      `the system Node version.`,
  };
}

/** Reports and exits with 78 (EX_CONFIG) instead of showing a module-resolution trace. */
export function assertSqlite(
  report: RuntimeReport = inspectSqlite(),
  exit: (code: number) => void = (code) => process.exit(code),
  write: (line: string) => void = (line) => console.error(line),
): void {
  if (report.ok) return;
  write(report.message);
  exit(78);
}
