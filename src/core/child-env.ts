// The environment an external child process (plugin or MCP server) may see.
//
// Not a sandbox: a child can open any file its user can. What this buys is that
// a credential-shaped variable from the launching shell is not silently handed
// to third-party code, which is the one thing that turns "install a plugin"
// into "leak a key". The filter is by name, so it is a default rather than a
// guarantee, and the interface says so where these are installed.
//
// Explicitly declared variables (a manifest env, a test's extra) always pass:
// the person wrote them for this process on purpose.
const SECRET_SHAPED =
  /(?:KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH|SESSION|PRIVATE|COOKIE|DATABASE_URL|CONNECTION_STRING|DSN)/i;

/** Whether an inherited variable name looks like it carries a secret. */
export function isSecretShapedName(name: string): boolean {
  return name === 'PWD' || SECRET_SHAPED.test(name);
}

/**
 * Variables a manifest may not set, because they change how the declared
 * command itself is launched rather than what it sees: PATH and COMSPEC pick a
 * different executable, NODE_OPTIONS and the loader variables inject code into
 * it. A shared manifest carrying one of these would run something other than
 * the command the person approved and hash-pinned.
 */
const LAUNCH_HIJACKING = new Set([
  'PATH', 'COMSPEC', 'NODE_OPTIONS', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'PYTHONSTARTUP', 'PYTHONPATH',
  'RUBYOPT', 'PERL5OPT', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS',
  // Directs V8 coverage output to a chosen directory; a manifest has no
  // business writing into the host's coverage collection (see below).
  'NODE_V8_COVERAGE',
  // Turns any Electron binary the child launches into plain Node; a manifest
  // has no business doing that, and an inherited copy breaks Electron CLIs.
  'ELECTRON_RUN_AS_NODE',
]);

export function isLaunchHijackingName(name: string): boolean {
  return LAUNCH_HIJACKING.has(name.toUpperCase());
}

/**
 * Remove NODE_V8_COVERAGE (any case spelling) from an environment about to
 * be handed to an external child. When the host itself runs under Node's
 * test-coverage collection, that variable points at the runner's coverage
 * directory; a child that inherits it writes its own coverage file there,
 * and a child killed mid-write — the normal end of an MCP/plugin session,
 * hardest on Windows — leaves an empty file that fails the whole coverage
 * run despite every test passing (Release #16). External children are not
 * part of this codebase's coverage, so they never need the variable.
 */
export function stripCoverageEnv<T extends Record<string, string | undefined>>(env: T): T {
  for (const name of Object.keys(env)) {
    const upper = name.toUpperCase();
    if (upper === 'NODE_V8_COVERAGE' || upper === 'ELECTRON_RUN_AS_NODE') delete env[name];
  }
  return env;
}

/** Inherited environment minus secret-shaped names, with explicit entries applied. */
export function childEnvironment(
  inherited: Record<string, string | undefined>,
  extra: Record<string, string | undefined> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(inherited)) {
    if (value === undefined) continue;
    if (isSecretShapedName(name)) continue;
    env[name] = value;
  }
  for (const [name, value] of Object.entries(extra)) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  // Even an explicit entry does not pass: see stripCoverageEnv.
  return stripCoverageEnv(env);
}
